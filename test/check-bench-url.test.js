import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {describe, it} from 'node:test'

import {boardFailures} from '../scripts/check-bench-url.js'

const BOARD_URL = 'https://raw.githubusercontent.com/lucasschirm/devinp/main/data/benchlm-scores.json'

const doc = (slugs, updated = '2026-12-14') => ({
  updated,
  source: 'https://benchlm.ai/api/data/leaderboard?category=coding&limit=200',
  models: Object.fromEntries(slugs.map((s, i) => [s, {score: 50 + i, benchName: s, supported: true}])),
})

describe('check-bench-url — boardFailures', () => {
  it('accepts the served board and a refresh that is ahead of it', () => {
    const main = doc(['gpt-6-astra', 'swe-2', 'glm-5.3'])
    assert.deepEqual(boardFailures(main, main, BOARD_URL), [])

    // A `npm run update-benchlm` branch: more models, new ones main has never
    // served. This is the state every refresh PR is in, so it must pass — the
    // first version of this check compared entry counts and failed it.
    const refresh = doc(['gpt-6-astra', 'swe-2', 'glm-5.3', 'gpt-6.3-astra', 'ergo-1.0'], '2026-12-20')
    assert.deepEqual(boardFailures(refresh, main, BOARD_URL), [])
    // …and the mirror image: the tree ahead of a URL that is behind it.
    assert.deepEqual(boardFailures(main, refresh, BOARD_URL), [])
  })

  it('accepts a refresh that also drops retired models', () => {
    const main = doc(['a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'retired-1'])
    const refresh = doc(['a-1', 'a-2', 'a-3', 'a-4', 'a-5'])
    assert.deepEqual(boardFailures(refresh, main, BOARD_URL), [])
  })

  it('rejects a document that is not this board', () => {
    const ours = doc(['gpt-6-astra', 'swe-2', 'glm-5.3'])
    assert.match(
      boardFailures(doc(['someone-else-1', 'someone-else-2', 'someone-else-3']), ours, BOARD_URL).join('\n'),
      /shares only 0 of 3 slugs/,
    )
    // Half is the line: exactly half passes, one short of it does not.
    assert.deepEqual(boardFailures(doc(['x-1', 'x-2', 'ours-1', 'ours-2']), doc(['ours-1', 'ours-2', 'z']), BOARD_URL), [])
    assert.equal(
      boardFailures(doc(['x-1', 'x-2', 'x-3', 'ours-1', 'ours-2']), doc(['ours-1', 'ours-2', 'z']), BOARD_URL).length,
      1,
    )
  })

  it('rejects documents that are not bench data at all', () => {
    const ours = doc(['gpt-6-astra', 'swe-2'])
    for (const body of [null, undefined, '404: Not Found', [], {}, {models: {}}]) {
      assert.ok(boardFailures(body, ours, BOARD_URL).length > 0, JSON.stringify(body))
    }
    assert.match(boardFailures({models: {'gpt-6-astra': {}}}, ours, BOARD_URL).join('\n'), /"updated" that is not a date/)
  })

  it('names the URL it is complaining about', () => {
    const [failure] = boardFailures({models: {}}, doc(['a']), 'https://example.com/x.json')
    assert.match(failure, /https:\/\/example\.com\/x\.json/)
  })
})

describe('check-bench-url — the tree it runs against', () => {
  it('ships a scores document the same rules accept', async () => {
    const bundled = JSON.parse(await readFile(new URL('../data/benchlm-scores.json', import.meta.url), 'utf8'))
    assert.deepEqual(boardFailures(bundled, bundled, BOARD_URL), [])
  })
})
