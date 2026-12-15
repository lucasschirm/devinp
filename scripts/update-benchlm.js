#!/usr/bin/env node

/**
 * Refresh data/benchlm-scores.json from the BenchLM leaderboard API.
 *
 * Manual run only:  npm run update-benchlm
 *
 * Merging the result to main is the whole release. The CLI reads this file
 * from GitHub raw at run time (src/lib/scores.js, one fetch per machine per
 * 7 days), so a scores-only commit is live for every install inside a week
 * with no new npm version — `publish.yml` ignores this path on purpose. The
 * committed copy still matters: it is what ships in the tarball, the fallback
 * for an offline machine and for installs too old to know about the raw URL.
 *
 * BenchLM (benchlm.ai) aggregates benchmark results into per-category
 * scores. We take the "coding" category board and keep the entries that
 * map to a Devin model family. The default page size is 50; LIMIT is raised
 * so the long tail (smaller families further down the board) is included.
 */

import {execFile} from 'node:child_process'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const execFileAsync = promisify(execFile)

const BENCHLM_URL = 'https://benchlm.ai/api/data/leaderboard'
const LIMIT = 200
const OUT_FILE = fileURLToPath(new URL('../data/benchlm-scores.json', import.meta.url))
const SAMPLE_FILE = fileURLToPath(new URL('../sample/models.json', import.meta.url))

/**
 * Manual overrides for BenchLM model names that do not normalize to a family
 * slug. Key: normalize(model name), value: family slug.
 * Extend this when the run reports unmatched names below — but only on
 * evidence, because a wrong entry puts somebody else's score in the Bench
 * column and nothing downstream can catch it. What convinces here is the
 * per-token price: `devin models list` publishes it and so does the board
 * (`inputPrice`/`outputPrice`), so a candidate is the same product when both
 * agree and the vendor matches. Names alone do not decide it: "Nemotron 3.5
 * Super VL 120B A12B" and "Nemotron 3.5 Lightning 30B A3B NVFP4" look close
 * to two Devin families and are left alone — VL and NVFP4 builds are different
 * models, and the board prices them null/0 against Devin's $0.20/$0.50 and
 * $0.05/$0.20.
 */
const MANUAL_MAP = {
  kimik27code: 'kimi-k2.7',
  deepseekv4pro0813: 'deepseek-v4-pro',
  // Dated snapshots of one family: the board lists each evaluation cut as its
  // own row ("… 1017", "… 1214"). Devin's family slug is now
  // `deepseek-v4.1-flash-1017`, so the 1017 row matches directly via exact
  // normalization; 1214 shares creator and price and maps to the same family
  // (the merge below keeps the `supported` one) so the family keeps its score
  // when the older row eventually disappears.
  deepseekv41flash1017: 'deepseek-v4.1-flash-1017',
  deepseekv41flash1214: 'deepseek-v4.1-flash-1017',
  // Devin sells Amazon's Ergo as "Ergo 1.0": same vendor, same $1 in / $3 out
  // per 1M, and `supported` evidence on the board.
  amazonergo: 'ergo-1.0',
}

function normalize(name) {
  return name
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9]+/g, '')
}

/**
 * Order-insensitive signature: "GPT-5.3 Codex" and "Codex GPT-5.3" both
 * → "5.3|codex|gpt". Catches word-order differences between BenchLM names
 * and family labels that exact normalized equality would miss.
 */
function signature(name) {
  const bare = name.toLowerCase().replace(/\([^)]*\)/g, '')
  return (bare.match(/\d+\.\d+|\d+|[a-z]+/g) ?? []).sort().join('|')
}

async function fetchBoard() {
  const url = `${BENCHLM_URL}?category=coding&limit=${LIMIT}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`)
  return res.json()
}

async function fetchBenchlm() {
  const board = await fetchBoard()
  const merged = new Map()
  for (const model of board.models ?? []) {
    const score = model.categoryScores?.coding
    if (score == null) continue
    merged.set(model.model, {score, supported: model.evidenceStatus === 'supported'})
  }
  return {merged, updated: board.lastUpdated ?? null}
}

async function loadFamilies() {
  try {
    const {stdout} = await execFileAsync('devin', ['models', 'list', '--format', 'json'], {
      maxBuffer: 64 * 1024 * 1024,
    })
    return JSON.parse(stdout).families
  } catch {
    console.warn('warning: `devin models list` unavailable, falling back to sample/models.json')
    return JSON.parse(await readFile(SAMPLE_FILE, 'utf8')).families
  }
}

function buildSlugIndex(families) {
  const exact = new Map()
  const bySignature = new Map()
  for (const family of families) {
    for (const key of [family.family_label, family.slug, ...(family.aliases ?? [])]) {
      const normalized = normalize(key)
      if (normalized) exact.set(normalized, family.slug)
    }
    // Signature index deliberately skips aliases: they are single loose
    // words ("claude", "gemini") that must not drive fuzzy matching.
    for (const key of [family.family_label, family.slug]) {
      const sig = signature(key)
      if (!sig) continue
      const existing = bySignature.get(sig)
      bySignature.set(sig, !existing || existing === family.slug ? family.slug : null)
    }
  }
  return {exact, bySignature}
}

const {merged, updated} = await fetchBenchlm()
const families = await loadFamilies()
const {exact, bySignature} = buildSlugIndex(families)
const knownSlugs = new Set(families.map((f) => f.slug))

const models = {}
const unmatched = []
for (const [name, record] of merged) {
  const key = normalize(name)
  const candidate = exact.get(key) ?? bySignature.get(signature(name)) ?? MANUAL_MAP[key]
  const slug = candidate && knownSlugs.has(candidate) ? candidate : null
  if (!slug) {
    unmatched.push(name)
    continue
  }
  const existing = models[slug]
  // Prefer entries with supported evidence; otherwise keep the best score.
  const better =
    !existing ||
    (record.supported && !existing.supported) ||
    (record.supported === existing.supported && record.score > existing.score)
  if (better) {
    models[slug] = {
      score: record.score,
      benchName: name,
      supported: record.supported,
    }
  }
}

const output = {
  updated: updated ?? new Date().toISOString().slice(0, 10),
  source: `${BENCHLM_URL}?category=coding&limit=${LIMIT}`,
  models: Object.fromEntries(Object.entries(models).sort(([a], [b]) => a.localeCompare(b))),
  unmatched: unmatched.sort(),
}
await mkdir(dirname(OUT_FILE), {recursive: true})
await writeFile(OUT_FILE, JSON.stringify(output, null, 2) + '\n')

console.log(`wrote ${OUT_FILE}`)
console.log('merging this to main is enough: devinp reads it from GitHub raw (cached 7 days), no release needed')
console.log(`matched ${Object.keys(models).length} of ${merged.size} BenchLM models to ${families.length} families`)
if (unmatched.length) {
  console.log(`unmatched (${unmatched.length}):`)
  for (const name of unmatched) console.log(`  - ${name}`)
  console.log('add entries to MANUAL_MAP in scripts/update-benchlm.js to map these')
}
