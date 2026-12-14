import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {after, describe, it} from 'node:test'

import Command from '../src/command.js'

/**
 * The command's own wiring: which scores the table gets, what the footer says
 * about them, and what the new flags do to the network. The loader's decision
 * table is test/scores.test.js — these cover the parts only the command has:
 * a flag that never reaches the loader, a cache written somewhere else, a
 * footer that forgets to admit where the numbers came from.
 */

const ROOT = new URL('..', import.meta.url).pathname
const SOURCE = join(ROOT, 'sample', 'models.json')
const pjson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const RAW_URL = 'https://raw.githubusercontent.com/lucasschirm/devinp/main/data/benchlm-scores.json'
const CACHE_FILE = 'benchlm-scores.json'

// Instances can't be recovered from `Command.run` (it resolves to whatever
// `run()` returned), so the subclass registers itself.
const instances = []
// Scratch dirs are removed once the suite is done, not when a run ends: the
// assertions read the cache the run just wrote.
const tempDirs = []

class Recorded extends Command {
  constructor(...args) {
    super(...args)
    this.logged = []
    this.warnings = []
    instances.push(this)
  }

  log(...parts) {
    this.logged.push(parts.join(' '))
  }

  warn(message) {
    this.warnings.push(String(message))
  }
}

after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, {recursive: true, force: true})))
})

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'devinp-cmd-'))
  tempDirs.push(dir)
  return dir
}

const ok = (payload) => ({ok: true, status: 200, text: async () => JSON.stringify(payload)})
const failure = (status) => ({ok: false, status, text: async () => 'unavailable'})

const LIVE = {
  updated: '2026-04-01',
  source: 'https://benchlm.ai/api/data/leaderboard?category=coding&limit=200',
  // A slug the sample snapshot really has, so the score lands on a row.
  models: {'swe-2': {score: 61.5, benchName: 'SWE 2', supported: true}},
}

/**
 * Run the real command against a fake network in a private cache directory.
 *
 * The cache dir is set the way a user would (`DEVINP_CACHE_DIR`) because oclif
 * computes `config.cacheDir` itself — an injected one is overwritten by
 * `Config.load`. Without it, the runs would write into the machine's real
 * cache; with a stubbed fetch, they would never reach GitHub either.
 */
async function run(argv, {response = failure(503), dir, env = {}} = {}) {
  const cacheDir = dir ?? (await scratch())
  const calls = []
  const saved = {}
  const realFetch = globalThis.fetch
  const keys = ['DEVINP_CACHE_DIR', 'DEVINP_OFFLINE', 'DEVINP_BENCH_URL', ...Object.keys(env)]
  for (const key of keys) saved[key] = process.env[key]
  // Start from a clean slate: a DEVINP_* left over in the developer's shell
  // would silently change what the command does.
  delete process.env.DEVINP_OFFLINE
  delete process.env.DEVINP_BENCH_URL
  process.env.DEVINP_CACHE_DIR = cacheDir
  Object.assign(process.env, env)
  globalThis.fetch = async (url, options) => {
    calls.push({url, options})
    return response
  }
  try {
    await Recorded.run(['--source', SOURCE, ...argv], {root: ROOT, pjson})
    const instance = instances.at(-1)
    return {output: instance.logged.join('\n'), warnings: instance.warnings, calls, dir: cacheDir}
  } finally {
    globalThis.fetch = realFetch
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

describe('devinp command × bench scores', () => {
  it('prints live scores and seeds the cache in the CLI cache dir', async () => {
    const {output, calls, dir} = await run([], {response: ok(LIVE)})
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, RAW_URL)
    assert.match(output, /BenchLM \(coding\) · updated 2026-04-01 · live from GitHub/)
    assert.match(output, /61\.5%/, 'the live score reaches the table')

    const entry = JSON.parse(await readFile(join(dir, CACHE_FILE), 'utf8'))
    assert.equal(entry.url, RAW_URL)
    assert.deepEqual(entry.data, LIVE)
  })

  it('serves a fresh cache on the next run without fetching', async () => {
    const dir = await scratch()
    await writeFile(
      join(dir, CACHE_FILE),
      JSON.stringify({v: 1, url: RAW_URL, fetchedAt: new Date().toISOString(), data: LIVE}),
    )
    const {output, calls} = await run([], {response: ok(LIVE), dir})
    assert.equal(calls.length, 0, 'a cache younger than 7 days costs no request')
    assert.match(output, /cached 0m ago/)
    assert.match(output, /61\.5%/)
  })

  it('re-fetches when the cache has passed its 7 days', async () => {
    const dir = await scratch()
    await writeFile(
      join(dir, CACHE_FILE),
      JSON.stringify({
        v: 1,
        url: RAW_URL,
        fetchedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
        data: LIVE,
      }),
    )
    const {output, calls} = await run([], {response: ok({...LIVE, updated: '2026-04-20'}), dir})
    assert.equal(calls.length, 1)
    assert.match(output, /updated 2026-04-20 · live from GitHub/)

    const entry = JSON.parse(await readFile(join(dir, CACHE_FILE), 'utf8'))
    assert.ok(Date.parse(entry.fetchedAt) > Date.now() - 60_000, 'the stamp moved to now')
  })

  it('--offline keeps the network untouched and complains about nothing', async () => {
    const {output, calls} = await run(['--offline'])
    assert.equal(calls.length, 0)
    assert.match(output, /bundled with this version$/)
    assert.doesNotMatch(output, /fetch failed/)
  })

  it('DEVINP_OFFLINE works the same as --offline', async () => {
    const {output, calls} = await run([], {response: ok(LIVE), env: {DEVINP_OFFLINE: '1'}})
    assert.equal(calls.length, 0)
    assert.match(output, /bundled with this version$/)
  })

  it('--refresh-bench that cannot reach GitHub warns instead of failing quietly', async () => {
    const {output, warnings, calls} = await run(['--refresh-bench'], {response: failure(504)})
    assert.equal(calls.length, 1)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /could not refresh bench scores/)
    assert.match(warnings[0], /HTTP 504/)
    // Still a table — with the scores that shipped in the package, labelled.
    assert.match(
      output,
      /BenchLM \(coding\) · updated \d{4}-\d{2}-\d{2} · bundled with this version · fetch failed: HTTP 504/,
    )
  })

  it('--json rows carry the live scores', async () => {
    const {output} = await run(['--json'], {response: ok(LIVE)})
    const scored = JSON.parse(output).filter((row) => row.bench)
    assert.equal(scored.length, 1)
    assert.equal(scored[0].bench.score, 61.5)
  })
})
