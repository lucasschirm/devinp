#!/usr/bin/env node

/**
 * Assert the URL that devinp reads at run time actually serves *this* board:
 * reachable, a scores document, and recognizably the same one the tree ships.
 *
 * What it does **not** require is that the URL be as fresh as the tree. A
 * scores-refresh branch is ahead of main by design — that is the whole point of
 * `npm run update-benchlm` — so "main serves at least as many entries as the
 * tree" would turn every refresh PR red (it did, on its first outing). The
 * failure this job exists to catch is the URL quietly pointing somewhere
 * else, which a count comparison cannot tell from a refresh in flight; slug
 * overlap can.
 *
 * The URL comes from `benchUrl()` itself, not from a string copied into the
 * workflow: the thing being tested is the thing the CLI uses.
 *
 * Usage: node scripts/check-bench-url.js   (CI: .github/workflows/ci.yml)
 */

import {readFile} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'

import {benchUrl} from '../src/lib/scores.js'

const TIMEOUT_MS = 15_000

/**
 * Why the served document is not this board. Empty means it is.
 *
 * `remote` may be anything the network handed back; `bundled` is the tree's
 * own copy of the same file.
 */
export function boardFailures(remote, bundled, url = 'the bench URL') {
  const failures = []
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) {
    return [`${url} did not return a scores document`]
  }
  const served = Object.keys(remote.models ?? {})
  const inTree = new Set(Object.keys(bundled?.models ?? {}))
  if (served.length === 0) failures.push(`${url} served no "models" entries`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(remote.updated))) {
    failures.push(`${url} served an "updated" that is not a date: ${JSON.stringify(remote.updated)}`)
  }
  // Same-document check. A refresh adds and drops slugs (new models appear on
  // the board, retired ones leave it), but a document that is not this board —
  // a fork, another branch, somebody else's `data/benchlm-scores.json` — shares
  // little or nothing with it. Half the served slugs is a line no honest
  // refresh crosses and a wrong pointer does not.
  const overlap = served.filter((slug) => inTree.has(slug))
  if (served.length && overlap.length * 2 < served.length) {
    failures.push(`${url} shares only ${overlap.length} of ${served.length} slugs with the tree — that is not the same board`)
  }
  return failures
}

// --- main (skipped when imported as a module by the tests) ---
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pjson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const bundled = JSON.parse(
    await readFile(new URL('../data/benchlm-scores.json', import.meta.url), 'utf8'),
  )

  // The URL that ships with the package, not the one a developer's shell
  // happens to point at: DEVINP_BENCH_URL is an escape hatch for the CLI, and
  // here it would test the wrong thing.
  const override = process.env.DEVINP_BENCH_URL
  delete process.env.DEVINP_BENCH_URL
  const url = benchUrl(pjson.repository)
  if (override) process.env.DEVINP_BENCH_URL = override

  const failures = []
  let remote
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {accept: 'application/json'},
    })
    if (!response.ok) {
      failures.push(`GET ${url} → HTTP ${response.status}`)
    } else {
      const text = await response.text()
      try {
        remote = JSON.parse(text)
      } catch {
        // A renamed branch or moved file answers 404 with an HTML page; a
        // proxy can also hand back a captive-portal body. Neither is data.
        failures.push(`${url} did not return JSON (${text.length} bytes, starts ${JSON.stringify(text.slice(0, 60))})`)
      }
    }
  } catch (error) {
    failures.push(`GET ${url} → ${error?.name === 'TimeoutError' ? `timed out after ${TIMEOUT_MS}ms` : error.message}`)
  }

  if (remote) failures.push(...boardFailures(remote, bundled, url))

  if (failures.length) {
    console.error('FAIL: the URL devinp fetches its bench scores from is not serving this board')
    for (const failure of failures) console.error(`  - ${failure}`)
    console.error('Check the default branch, the path of data/benchlm-scores.json, and the repository URL in package.json.')
    process.exit(1)
  }

  const served = Object.keys(remote.models)
  const inTree = new Set(Object.keys(bundled.models))
  console.log(`ok: ${url}`)
  console.log(
    `    serves ${served.length} scores · updated ${remote.updated}` +
      ` · tree ships ${inTree.size}, updated ${bundled.updated}` +
      ` · ${served.filter((s) => inTree.has(s)).length} slugs in common`,
  )
}
