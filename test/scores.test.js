import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, it} from 'node:test'

import {benchOriginNote, benchUrl, CACHE_TTL_MS, loadScores} from '../src/lib/scores.js'

const NOW = Date.parse('2026-03-15T12:00:00.000Z')
const RAW_URL = 'https://raw.githubusercontent.com/lucasschirm/devinp/main/data/benchlm-scores.json'

const scoresDoc = (label, score = 42) => ({
  updated: '2026-03-01',
  source: 'https://benchlm.ai/api/data/leaderboard?category=coding&limit=200',
  models: {'model-a': {score, benchName: `${label} model`, supported: true}},
  unmatched: [],
})

/** A temp workspace: <dir>/data/benchlm-scores.json (bundled) + <dir>/cache. */
async function workspace({bundled = scoresDoc('bundled')} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'devinp-scores-'))
  await mkdir(join(root, 'data'), {recursive: true})
  if (bundled !== null) {
    await writeFile(join(root, 'data', 'benchlm-scores.json'), JSON.stringify(bundled))
  }
  return {root, cacheDir: join(root, 'cache')}
}

const cleanup = (root) => rm(root, {recursive: true, force: true})

/** fetch that answers with `payload` (or a status) and counts its calls. */
function fakeFetch(payload, {status = 200, failWith = null, body = null} = {}) {
  const calls = []
  const impl = async (url, options) => {
    calls.push({url, options})
    if (failWith) throw failWith
    if (status !== 200) return {ok: false, status}
    return {ok: true, status, text: async () => body ?? JSON.stringify(payload)}
  }
  return {impl, calls}
}

async function seedCache(cacheDir, {payload, ageMs = 60_000, url = RAW_URL, version = 1, fetchedAt} = {}) {
  await mkdir(cacheDir, {recursive: true})
  const entry = {
    v: version,
    url,
    fetchedAt: fetchedAt ?? new Date(NOW - ageMs).toISOString(),
    data: payload,
  }
  await writeFile(join(cacheDir, 'benchlm-scores.json'), JSON.stringify(entry))
  return entry
}

/** Run `fn` with `vars` applied to process.env, restoring them afterwards. */
async function withEnv(vars, fn) {
  const saved = {}
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('benchUrl', () => {
  it('builds the raw path for the default branch from package.json repository', () => {
    assert.equal(
      benchUrl({type: 'git', url: 'git+https://github.com/lucasschirm/devinp.git'}),
      RAW_URL,
    )
    assert.equal(benchUrl('github:lucasschirm/devinp'), RAW_URL)
    assert.equal(benchUrl('https://github.com/lucasschirm/devinp'), RAW_URL)
    assert.equal(benchUrl({url: 'git@github.com:acme/devinp.git'}), 'https://raw.githubusercontent.com/acme/devinp/main/data/benchlm-scores.json')
  })

  it('falls back to the upstream repo when repository is missing or not GitHub', () => {
    assert.equal(benchUrl(), RAW_URL)
    assert.equal(benchUrl({url: 'https://gitlab.example.com/devinp.git'}), RAW_URL)
  })

  it('lets DEVINP_BENCH_URL point at a fork or another ref', async () => {
    const custom = 'https://raw.githubusercontent.com/me/devinp/dev/data/benchlm-scores.json'
    await withEnv({DEVINP_BENCH_URL: custom}, async () => {
      assert.equal(benchUrl({url: 'git+https://github.com/lucasschirm/devinp.git'}), custom)
    })
    // An empty override is "not set", not "fetch nothing".
    await withEnv({DEVINP_BENCH_URL: '  '}, async () => {
      assert.equal(benchUrl(), RAW_URL)
    })
  })
})

describe('loadScores', () => {
  it('fetches the current board when there is no cache and stores it', async () => {
    const {root, cacheDir} = await workspace()
    const remote = scoresDoc('remote', 91)
    const {impl, calls} = fakeFetch(remote)
    try {
      const scores = await loadScores({root, cacheDir, repository: {url: 'git+https://github.com/lucasschirm/devinp.git'}, fetchImpl: impl, now: NOW})
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, RAW_URL)
      assert.deepEqual(scores.models, remote.models)
      assert.equal(scores.meta.origin, 'remote')
      assert.equal(scores.meta.originNote, 'live from GitHub')

      const entry = JSON.parse(await readFile(join(cacheDir, 'benchlm-scores.json'), 'utf8'))
      assert.equal(entry.url, RAW_URL)
      assert.equal(entry.fetchedAt, new Date(NOW).toISOString())
      assert.deepEqual(entry.data, remote)
    } finally {
      await cleanup(root)
    }
  })

  it('serves a cache younger than the TTL without touching the network', async () => {
    const {root, cacheDir} = await workspace()
    await seedCache(cacheDir, {payload: scoresDoc('cached', 77), ageMs: 3 * 24 * 60 * 60 * 1000})
    const {impl, calls} = fakeFetch(scoresDoc('remote'))
    try {
      const scores = await loadScores({root, cacheDir, fetchImpl: impl, now: NOW})
      assert.equal(calls.length, 0)
      assert.deepEqual(Object.keys(scores.models), ['model-a'])
      assert.equal(scores.models['model-a'].score, 77)
      assert.equal(scores.meta.origin, 'cache')
      assert.equal(scores.meta.stale, false)
      assert.equal(scores.meta.originNote, 'cached 3d ago')
    } finally {
      await cleanup(root)
    }
  })

  it('re-fetches once the cache is older than 7 days and rewrites it', async () => {
    const {root, cacheDir} = await workspace()
    await seedCache(cacheDir, {payload: scoresDoc('cached', 77), ageMs: CACHE_TTL_MS})
    const {impl, calls} = fakeFetch(scoresDoc('remote', 91))
    try {
      const scores = await loadScores({root, cacheDir, fetchImpl: impl, now: NOW})
      assert.equal(calls.length, 1, 'exactly at the TTL counts as stale')
      assert.equal(scores.models['model-a'].score, 91)
      assert.equal(scores.meta.origin, 'remote')
      const entry = JSON.parse(await readFile(join(cacheDir, 'benchlm-scores.json'), 'utf8'))
      assert.equal(entry.fetchedAt, new Date(NOW).toISOString())
    } finally {
      await cleanup(root)
    }
  })

  it('--refresh-bench ignores a fresh cache', async () => {
    const {root, cacheDir} = await workspace()
    await seedCache(cacheDir, {payload: scoresDoc('cached', 77), ageMs: 1000})
    const {impl, calls} = fakeFetch(scoresDoc('remote', 91))
    try {
      const scores = await loadScores({root, cacheDir, fetchImpl: impl, refresh: true, now: NOW})
      assert.equal(calls.length, 1)
      assert.equal(scores.models['model-a'].score, 91)
    } finally {
      await cleanup(root)
    }
  })

  it('keeps a stale cache when the fetch fails, and says so', async () => {
    const {root, cacheDir} = await workspace()
    await seedCache(cacheDir, {payload: scoresDoc('cached', 77), ageMs: 12 * 24 * 60 * 60 * 1000})
    const {impl} = fakeFetch(null, {status: 500})
    try {
      const scores = await loadScores({root, cacheDir, fetchImpl: impl, now: NOW})
      assert.equal(scores.models['model-a'].score, 77)
      assert.equal(scores.meta.origin, 'cache')
      assert.equal(scores.meta.stale, true)
      assert.match(scores.meta.notice, /HTTP 500/)
      assert.equal(scores.meta.originNote, 'cached 12d ago · fetch failed: HTTP 500')
    } finally {
      await cleanup(root)
    }
  })

  it('falls back to the bundled file when the fetch fails with no cache', async () => {
    const {root, cacheDir} = await workspace()
    const {impl} = fakeFetch(null, {failWith: new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com')})
    try {
      const scores = await loadScores({root, cacheDir, fetchImpl: impl, now: NOW})
      assert.equal(scores.models['model-a'].benchName, 'bundled model')
      assert.equal(scores.meta.origin, 'bundled')
      assert.match(scores.meta.notice, /ENOTFOUND/)
      assert.match(scores.meta.originNote, /^bundled with this version · fetch failed: /)
    } finally {
      await cleanup(root)
    }
  })

  it('--offline never fetches and never claims a fetch failed', async () => {
    const {root, cacheDir} = await workspace()
    await seedCache(cacheDir, {payload: scoresDoc('cached', 77), ageMs: 40 * 24 * 60 * 60 * 1000})
    const {impl, calls} = fakeFetch(scoresDoc('remote'))
    try {
      const scores = await loadScores({root, cacheDir, fetchImpl: impl, offline: true, now: NOW})
      assert.equal(calls.length, 0)
      assert.equal(scores.meta.origin, 'cache')
      assert.equal(scores.meta.notice, undefined)
      assert.equal(scores.meta.originNote, 'cached 40d ago')
    } finally {
      // Same again with no cache at all → bundled, no complaint.
      const bare = await workspace({bundled: null})
      try {
        const noCache = await loadScores({root: bare.root, cacheDir: join(bare.root, 'cache'), fetchImpl: impl, offline: true, now: NOW})
        assert.equal(calls.length, 0)
        assert.deepEqual(noCache.models, {})
        assert.equal(noCache.meta.origin, 'bundled')
        assert.equal(noCache.meta.originNote, 'bundled with this version')
      } finally {
        await cleanup(bare.root)
        await cleanup(root)
      }
    }
  })

  it('rejects a body that is not a scores document instead of serving it', async () => {
    for (const body of ['404: Not Found', JSON.stringify({models: {}}), JSON.stringify({models: []}), 'null']) {
      const {root, cacheDir} = await workspace()
      const {impl} = fakeFetch(null, {body})
      try {
        const scores = await loadScores({root, cacheDir, fetchImpl: impl, now: NOW})
        assert.equal(scores.meta.origin, 'bundled', body.slice(0, 20))
        assert.match(scores.meta.notice, /not JSON|no "models" object/)
      } finally {
        await cleanup(root)
      }
    }
  })

  it('ignores cache entries it cannot trust', async () => {
    const cases = [
      {label: 'written for another URL', seed: {url: 'https://raw.githubusercontent.com/other/devinp/main/data/benchlm-scores.json'}},
      {label: 'written by an older format', seed: {version: 0}},
      {label: 'truncated mid-write', raw: '{"v":1,"url":"'},
      {label: 'without a fetch stamp', seed: {fetchedAt: 'yesterday'}},
      {label: 'holding no scores', seed: {payload: {}}},
    ]
    for (const {label, seed = {}, raw} of cases) {
      const {root, cacheDir} = await workspace()
      if (raw) {
        await mkdir(cacheDir, {recursive: true})
        await writeFile(join(cacheDir, 'benchlm-scores.json'), raw)
      } else {
        await seedCache(cacheDir, {...seed, payload: seed.payload ?? scoresDoc('cached', 77)})
      }
      const {impl, calls} = fakeFetch(scoresDoc('remote', 91))
      try {
        const scores = await loadScores({root, cacheDir, fetchImpl: impl, now: NOW})
        assert.equal(calls.length, 1, label)
        assert.equal(scores.models['model-a'].score, 91, label)
      } finally {
        await cleanup(root)
      }
    }
  })

  it('still returns live scores when the cache directory is unwritable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'devinp-scores-'))
    // A regular file where the cache directory should be: mkdir() refuses it.
    await writeFile(join(root, 'cache'), 'not a directory')
    const {impl} = fakeFetch(scoresDoc('remote', 91))
    try {
      const scores = await loadScores({root, cacheDir: join(root, 'cache'), fetchImpl: impl, now: NOW})
      assert.equal(scores.meta.origin, 'remote')
      assert.equal(scores.models['model-a'].score, 91)
    } finally {
      await cleanup(root)
    }
  })

  it('gives up on a hung fetch after its budget and keeps the bundled scores', async () => {
    const {root, cacheDir} = await workspace()
    const calls = []
    const hanging = (url, options) =>
      new Promise((_resolve, reject) => {
        calls.push({url, options})
        options.signal.addEventListener('abort', () => {
          const error = new Error('The operation was aborted due to timeout')
          error.name = 'TimeoutError'
          reject(error)
        })
      })
    try {
      const scores = await loadScores({root, cacheDir, fetchImpl: hanging, timeoutMs: 50, now: NOW})
      assert.equal(calls.length, 1)
      assert.ok(calls[0].options.signal, 'the fetch budget is enforced with an AbortSignal')
      assert.equal(scores.models['model-a'].benchName, 'bundled model')
      assert.match(scores.meta.notice, /timed out after 50ms/)
    } finally {
      await cleanup(root)
    }
  })

  it('tolerates a runtime with no fetch at all', async () => {
    const {root, cacheDir} = await workspace()
    const realFetch = globalThis.fetch
    try {
      // loadScores defaults fetchImpl to globalThis.fetch, so that is what
      // has to be missing — and it has to stay missing, or the test suite
      // reaches the network.
      globalThis.fetch = undefined
      const scores = await loadScores({root, cacheDir, now: NOW})
      assert.equal(scores.meta.origin, 'bundled')
      assert.match(scores.meta.notice, /no fetch/)
    } finally {
      globalThis.fetch = realFetch
      await cleanup(root)
    }
  })
})

describe('benchOriginNote', () => {
  it('names the source and, for older data, why it is not live', () => {
    assert.equal(benchOriginNote({origin: 'remote'}), 'live from GitHub')
    assert.equal(benchOriginNote({origin: 'cache', ageMs: 90 * 60 * 1000}), 'cached 1h ago')
    assert.equal(benchOriginNote({origin: 'bundled'}), 'bundled with this version')
    assert.equal(
      benchOriginNote({origin: 'bundled', notice: 'HTTP 404'}),
      'bundled with this version · fetch failed: HTTP 404',
    )
    // Live data with a stale note attached (a refresh that succeeded after an
    // earlier failure) must not advertise the old failure.
    assert.equal(benchOriginNote({origin: 'remote', notice: 'HTTP 500'}), 'live from GitHub')
    assert.equal(benchOriginNote({}), '')
  })
})

describe('bench scores shipped in the package', () => {
  it('data/benchlm-scores.json is a document the loader accepts', async () => {
    // This is the file the raw URL serves to every install, so a malformed
    // one has to fail here rather than in everyone's terminal footer.
    const doc = JSON.parse(await readFile(new URL('../data/benchlm-scores.json', import.meta.url), 'utf8'))
    assert.ok(Object.keys(doc.models).length > 0, 'bundled scores must not be empty')
    assert.match(String(doc.updated), /^\d{4}-\d{2}-\d{2}$/, 'updated must be a date')
    assert.ok(Object.values(doc.models).every((m) => typeof m.score === 'number'))

    const {root, cacheDir} = await workspace()
    const {impl, calls} = fakeFetch(scoresDoc('remote'))
    try {
      const scores = await loadScores({
        root: new URL('..', import.meta.url).pathname,
        cacheDir,
        fetchImpl: impl,
        offline: true,
        now: NOW,
      })
      assert.equal(calls.length, 0)
      assert.equal(scores.meta.origin, 'bundled')
      assert.equal(scores.meta.updated, doc.updated)
      assert.ok(Object.keys(scores.models).length > 0)
    } finally {
      await cleanup(root)
    }
  })
})
