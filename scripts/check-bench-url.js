#!/usr/bin/env node

/**
 * Assert the URL that devinp reads at run time actually serves a scores
 * document, and that it serves it at least as freshly as the copy in the tree.
 *
 * This is the check that keeps the no-release bench refresh honest. The
 * runtime fallback is deliberately silent — an unreachable raw URL downgrades
 * to the bundled file and still prints a table — so a renamed default branch,
 * a moved file, or a repository rename would degrade *every* install to
 * packaged scores without a single error anywhere. Only a check that fetches
 * the real URL from the real repository can see that.
 *
 * The URL comes from `benchUrl()` itself, not from a string copied into the
 * workflow: the thing being tested is the thing the CLI uses.
 *
 * Usage: node scripts/check-bench-url.js   (CI: .github/workflows/ci.yml)
 */

import {readFile} from 'node:fs/promises'

import {benchUrl} from '../src/lib/scores.js'

const TIMEOUT_MS = 15_000

const pjson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const bundled = JSON.parse(await readFile(new URL('../data/benchlm-scores.json', import.meta.url), 'utf8'))

// The URL that ships with the package, not the one a developer's shell happens
// to point at: DEVINP_BENCH_URL is an escape hatch for the CLI, and here it
// would test the wrong thing.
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
      // A renamed branch or moved file answers 404 with an HTML page; a proxy
      // can also hand back a captive-portal body. Neither is a scores document.
      failures.push(`${url} did not return JSON (${text.length} bytes, starts ${JSON.stringify(text.slice(0, 60))})`)
    }
  }
} catch (error) {
  failures.push(`GET ${url} → ${error?.name === 'TimeoutError' ? `timed out after ${TIMEOUT_MS}ms` : error.message}`)
}

if (remote) {
  const served = Object.keys(remote.models ?? {})
  const expected = Object.keys(bundled.models ?? {})
  if (served.length === 0) failures.push(`${url} served no "models" entries`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(remote.updated))) {
    failures.push(`${url} served an "updated" that is not a date: ${JSON.stringify(remote.updated)}`)
  }
  if (served.length && served.length < expected.length) {
    // More slugs than this is normal (a refresh adds models); fewer means main
    // lost data that the package still ships — a bad merge, or the wrong ref.
    failures.push(
      `${url} serves ${served.length} scores but the tree ships ${expected.length} — main should never be behind the package`,
    )
  }
}

if (failures.length) {
  console.error('FAIL: the bench scores devinp fetches at run time are not reachable')
  for (const failure of failures) console.error(`  - ${failure}`)
  console.error('Check the default branch, the path of data/benchlm-scores.json, and the repository URL in package.json.')
  process.exit(1)
}

console.log(`ok: ${url}`)
console.log(
  `    ${Object.keys(remote.models).length} scores · updated ${remote.updated}` +
    ` (bundled in the tree: ${Object.keys(bundled.models).length}, updated ${bundled.updated})`,
)
