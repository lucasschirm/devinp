import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises'
import {dirname, join} from 'node:path'

/**
 * Bench scores, in three tiers — the first one we can get, in this order:
 *
 *   1. `data/benchlm-scores.json` fetched from the repository over GitHub raw,
 *      attempted whenever the cache is older than a week (or absent);
 *   2. a cache entry less than a week old;
 *   3. the copy of that file that shipped inside the installed package.
 *
 * Before this, tier 3 was the only one: scores travelled inside the tarball,
 * so refreshing the board meant `npm run update-benchlm` **and** a patch
 * release **and** every user upgrading before they saw a different number.
 * Reading the same file straight from the repository turns a bench refresh
 * into a merge to main — live for every install within a cache TTL, with no
 * new version at all (which is exactly what `.github/workflows/publish.yml`
 * now assumes when it ignores `data/benchlm-scores.json`).
 *
 * Tier 3 stays as the floor: an offline machine, a blocked egress, a proxy
 * that eats the request, or an install too old to know about the raw URL all
 * still get a table with scores in it. The cache exists because devinp is run
 * in shells and agent loops, sometimes in a burst — one request per week is
 * what makes "always try the network" cheap enough to leave on by default.
 */

// The repository and file whose raw URL carries the current board. Only used
// when package.json's `repository` cannot be read as a GitHub URL.
const DEFAULT_REPO = 'lucasschirm/devinp'
const REF = 'main'
// Same path in the repository and inside the package — that is the point.
const SCORES_PATH = 'data/benchlm-scores.json'

// A week: short enough that a refreshed board lands well before the next
// release would have, long enough that a day of heavy `devinp` use costs one
// request.
export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

// Prices come from `devin`, which is allowed up to 30s. The scores are a
// column next to those prices, so a dead network must not add another long
// wait to a command the user is watching.
export const FETCH_TIMEOUT_MS = 4_000

// Bumped when the cache entry shape changes, so old entries are ignored
// rather than misread.
const CACHE_VERSION = 1
const CACHE_FILE = 'benchlm-scores.json'

// The failure reason ends up in a table footer, where a stack trace or a
// whole HTML error page would push the legend off the screen.
const MAX_NOTICE = 120

// npm accepts `repository` as "github:user/repo", an object with a url, a
// plain URL, or a `git+ssh://` form — all of them end in github.com/<owner>/
// <repo>, optionally suffixed with .git.
const GITHUB_REPO = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/?#].*)?$/

/**
 * The raw URL of the current board.
 *
 * Derived from package.json's `repository` (with `DEVINP_BENCH_URL` as the
 * escape hatch) rather than hardcoded, so a fork or a rename keeps working
 * instead of quietly fetching someone else's numbers — the raw path has to
 * move with the repo, and a stale one fails silently by falling back to the
 * bundled file.
 */
export function benchUrl(repository) {
  const override = process.env.DEVINP_BENCH_URL?.trim()
  if (override) return override
  const raw = typeof repository === 'string' ? repository : repository?.url
  const repo = raw?.match(GITHUB_REPO)?.[1] ?? DEFAULT_REPO
  return `https://raw.githubusercontent.com/${repo}/${REF}/${SCORES_PATH}`
}

/**
 * Shape-check a scores document. A board with no entries is treated as
 * broken rather than as "no scores today": silently rendering an empty Bench
 * column is how a 404 page or a half-written file would pass for data.
 */
function scoresFrom(payload, {requireEntries = true} = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const {models} = payload
  if (!models || typeof models !== 'object' || Array.isArray(models)) return null
  if (requireEntries && Object.keys(models).length === 0) return null
  return {
    models,
    meta: {updated: payload.updated, source: payload.source, unmatched: payload.unmatched ?? []},
  }
}

/**
 * The file inside the installed package. A missing or unreadable copy is not
 * an error — the CLI has always worked without scores.
 */
async function readBundled(root) {
  if (!root) return {models: {}, meta: {}}
  try {
    const parsed = JSON.parse(await readFile(join(root, SCORES_PATH), 'utf8'))
    return scoresFrom(parsed, {requireEntries: false}) ?? {models: {}, meta: {}}
  } catch {
    return {models: {}, meta: {}}
  }
}

/**
 * Read the cache entry. Returns null (never throws) for anything that is not
 * a usable, matching entry: a missing file, a truncated write, an entry
 * written for another URL (a `DEVINP_BENCH_URL` pointing at a fork must not
 * answer for the upstream one), an unknown version, or a stamp we cannot
 * parse — an unstamped entry is not "very fresh", it is unknown.
 */
async function readCache(path, {url, now, ttlMs}) {
  let entry
  try {
    entry = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
  if (!entry || entry.v !== CACHE_VERSION || entry.url !== url) return null
  const fetchedAt = Date.parse(entry.fetchedAt ?? '')
  if (!Number.isFinite(fetchedAt)) return null
  const scores = scoresFrom(entry.data)
  if (!scores) return null
  const ageMs = Math.max(0, now - fetchedAt)
  return {
    models: scores.models,
    meta: {...scores.meta, ageMs, fetchedAt: entry.fetchedAt, stale: ageMs >= ttlMs},
  }
}

/**
 * Store a fetch result. Best effort: a read-only or unwritable cache
 * directory costs this run its cache, not its scores. Written to a temporary
 * name and renamed, because two devinp runs sharing a cache (or a Ctrl-C
 * between the open and the last byte) must not leave half a JSON file that
 * the next run has to throw away.
 */
async function writeCache(path, {url, payload, now}) {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    await mkdir(dirname(path), {recursive: true})
    const entry = {
      v: CACHE_VERSION,
      url,
      fetchedAt: new Date(now).toISOString(),
      data: payload,
    }
    await writeFile(tmp, JSON.stringify(entry, null, 2) + '\n')
    await rename(tmp, path)
    return true
  } catch {
    await unlink(tmp).catch(() => {})
    return false
  }
}

function failureText(error, timeoutMs = FETCH_TIMEOUT_MS) {
  const name = error?.name
  if (name === 'TimeoutError' || name === 'AbortError') return `timed out after ${timeoutMs}ms`
  const message = String(error?.message ?? error ?? 'unknown error').trim()
  return message || 'unknown error'
}

/**
 * Fetch the current board from GitHub raw. Throws a short, human-readable
 * reason (status line, unreadable body, unparsable JSON) — the caller turns
 * that into a footer note, so it has to be informative in one line.
 */
async function fetchScores(url, {timeoutMs, fetchImpl}) {
  if (typeof fetchImpl !== 'function') throw new Error('no fetch available (Node >= 18 provides one)')
  let response
  try {
    response = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      headers: {accept: 'application/json', 'user-agent': 'devinp/bench'},
    })
  } catch (error) {
    // No URL in the message: `meta.url` carries it, and the raw path is long
    // enough to push the reason out of the footer on its own.
    throw new Error(failureText(error, timeoutMs))
  }
  if (!response?.ok) throw new Error(`HTTP ${response?.status ?? 'no response'}`)
  let text
  try {
    text = typeof response.text === 'function' ? await response.text() : JSON.stringify(await response.json())
  } catch (error) {
    // A connection dropped mid-body fails here, not above.
    throw new Error(`body unreadable (${failureText(error, timeoutMs)})`)
  }
  try {
    return JSON.parse(text)
  } catch {
    // GitHub answers a missing ref with an HTML "404: Not Found", which
    // reaches here instead of the status line above when a proxy rewrites the
    // status code — the body is what gives it away.
    throw new Error(`body is not JSON (${text.length} bytes)`)
  }
}

function shortAge(ageMs) {
  if (!Number.isFinite(ageMs)) return '?'
  const minutes = Math.floor(ageMs / 60_000)
  if (minutes < 60) return `${Math.max(minutes, 0)}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/**
 * One-clause explanation of where the scores on screen came from, shown next
 * to the `updated` date. A number that is a week old is still correct — but
 * the user should be able to see that it is a week old, and why.
 */
export function benchOriginNote(meta) {
  if (!meta?.origin) return ''
  const parts = []
  if (meta.origin === 'remote') parts.push('live from GitHub')
  else if (meta.origin === 'cache') parts.push(`cached ${shortAge(meta.ageMs)} ago`)
  else parts.push('bundled with this version')
  // Explain a failed fetch only when what is on screen is not live: that is
  // the one case where the user is reading older numbers and should know why
  // (and it stays quiet on a `--offline` run, where nothing was attempted).
  if (meta.notice && meta.origin !== 'remote') parts.push(`fetch failed: ${meta.notice}`)
  return parts.join(' · ')
}

/** Attach the origin bookkeeping (and its wording) to a scores document. */
function withOrigin(scores, extra) {
  const meta = {...scores.meta, ...extra}
  meta.originNote = benchOriginNote(meta)
  return {...scores, meta}
}

/**
 * Load bench scores: fresh cache → GitHub raw → the copy in the package.
 *
 * Never throws. Whatever it returns carries `models` (slug → score) plus a
 * `meta` describing the data and, in `meta.origin` / `meta.originNote`, how
 * current it is — so the table can be honest about a score it could not
 * refresh instead of presenting week-old numbers as live.
 *
 * Options (all injectable for the tests):
 *   root        package root holding data/benchlm-scores.json
 *   cacheDir    writable cache directory (oclif's `config.cacheDir`)
 *   repository  package.json `repository`, used to build the raw URL
 *   url         explicit raw URL, overriding `repository` and the env
 *   offline     never touch the network (`--offline` / DEVINP_OFFLINE)
 *   refresh     ignore the TTL and fetch now (`--refresh-bench`)
 *   ttlMs       cache lifetime (default 7 days)
 *   timeoutMs   fetch budget (default 4s)
 *   fetchImpl   fetch implementation
 *   now         clock, in ms
 */
export async function loadScores({
  root,
  cacheDir,
  repository,
  url,
  offline = false,
  refresh = false,
  ttlMs = CACHE_TTL_MS,
  timeoutMs = FETCH_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
} = {}) {
  const target = url ?? benchUrl(repository)
  const cachePath = cacheDir ? join(cacheDir, CACHE_FILE) : null
  const cached = cachePath ? await readCache(cachePath, {url: target, now, ttlMs}) : null

  // A stale cache is worth fetching over; a fetch that fails is worth serving
  // from, because last week's board beats an empty Bench column.
  const attempted = Boolean(target) && !offline && (!cached || cached.meta.stale || refresh)
  let notice
  if (attempted) {
    try {
      const payload = await fetchScores(target, {timeoutMs, fetchImpl})
      const fresh = scoresFrom(payload)
      if (!fresh) throw new Error('body has no "models" object with entries')
      if (cachePath) await writeCache(cachePath, {url: target, payload, now})
      return withOrigin(fresh, {origin: 'remote', url: target, stale: false})
    } catch (error) {
      // Keep going with whatever cached/bundled data exists, carrying the
      // reason. Short by construction (see fetchScores).
      notice = failureText(error, timeoutMs).slice(0, MAX_NOTICE)
    }
  }

  if (cached) return withOrigin(cached, {origin: 'cache', url: target, notice, offline})
  const bundled = await readBundled(root)
  return withOrigin(bundled, {origin: 'bundled', url: target, notice, offline})
}
