import {Command, Flags} from '@oclif/core'

import {arrangeRows, buildRows, GROUP_IDS, SORT_IDS} from './lib/models.js'
import {renderTable} from './lib/render-table.js'
import {loadScores} from './lib/scores.js'
import {startServer} from './lib/server.js'
import {loadModelData} from './lib/source.js'

export default class Devinp extends Command {
  static summary = 'Show Devin model prices in a pretty table'
  static description = [
    'Reads prices from `devin models list --format json` (or a saved snapshot via',
    '--source), joins BenchLM coding scores — the newest data/benchlm-scores.json',
    'from GitHub, cached for 7 days, with the copy bundled in this package as the',
    'fallback — and renders a sorted pricing table. Thinking-effort variants that',
    'share a price are collapsed into one row.',
  ].join('\n')

  static examples = [
    '<%= config.bin %>',
    '<%= config.bin %> -o=input',
    '<%= config.bin %> -o=bench -g=family',
    '<%= config.bin %> --web --port 8080',
    '<%= config.bin %> --source sample/models.json',
    'devin models list --format json | <%= config.bin %> --source=-',
    '<%= config.bin %> --offline       # never touch the network for bench scores',
    '<%= config.bin %> --refresh-bench # ignore the 7-day cache and fetch now',
  ]

  static flags = {
    order: Flags.string({
      char: 'o',
      options: SORT_IDS,
      default: 'value',
      summary: 'sort by input | cached | output price, bench score, or value (Bench ÷ output)',
    }),
    group: Flags.string({
      char: 'g',
      options: GROUP_IDS,
      summary: 'group rows into sections by family | price | context size',
    }),
    web: Flags.boolean({
      summary: 'serve the table on a local webpage instead of printing',
      default: false,
      exclusive: ['json'],
    }),
    port: Flags.integer({
      summary: 'port for --web',
      default: 4321,
      dependsOn: ['web'],
    }),
    source: Flags.string({
      summary:
        'load prices from a saved `devin models list --format json` file, or from stdin with --source=- (use it when the CLI pages its output instead of writing it to the pipe)',
    }),
    json: Flags.boolean({
      summary: 'print normalized rows as JSON instead of a table',
      default: false,
    }),
    offline: Flags.boolean({
      summary: 'never fetch bench scores; use the cache or the bundled file',
      default: false,
      env: 'DEVINP_OFFLINE',
      exclusive: ['refresh-bench'],
    }),
    'refresh-bench': Flags.boolean({
      summary: 'ignore the 7-day bench cache and fetch the current scores now',
      default: false,
    }),
  }

  async run() {
    const {flags} = await this.parse(Devinp)

    // Started before the price lookup so the two overlap: `devin` is the slow
    // part, and a weekly bench refresh should never feel like extra waiting.
    // loadScores never rejects, so the pending promise cannot go unhandled if
    // the prices fail first (and its fetch budget bounds how long a failed
    // run lingers before exiting).
    const scoresPromise = loadScores({
      root: this.config.root,
      cacheDir: this.config.cacheDir,
      repository: this.config.pjson?.repository,
      offline: flags.offline,
      refresh: flags['refresh-bench'],
    })

    let data
    try {
      const loaded = await loadModelData({source: flags.source})
      if (loaded.truncated) {
        this.warn('devin output was truncated mid-stream — showing partial data, re-run for the full list')
      }
      const skipped = loaded.resolution?.skipped ?? []
      if (skipped.length > 0 && loaded.resolution.verified) {
        // The run worked, but only because devinp looked past a `devin` that
        // is not the CLI. Say so: the user's own shell tools hit the same trap.
        this.warn(`skipped ${skipped.map((c) => `${c.path} (${c.reason})`).join(', ')} — not the Devin CLI; using ${loaded.resolution.command}. Put its directory first on PATH to silence this`)
      }
      if (loaded.retries > 0) {
        // Naming the capture that worked keeps an unwritable TMPDIR from
        // looking like a pager, and vice versa.
        this.warn(`devin needed ${loaded.retries + 1} attempts to hand over the model list — the data arrived via ${loaded.via ?? 'a fallback'} (something on this machine interferes with \`devin models list\`; DEVINP_TMP sets the scratch directory)`)
      }
      data = loaded.data
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error), {exit: 1})
    }

    const scores = await scoresPromise
    if (flags['refresh-bench'] && scores.meta.origin !== 'remote') {
      // The user asked for the current board specifically; a footer note is
      // too quiet an answer when it did not arrive.
      this.warn(`could not refresh bench scores from ${scores.meta.url} (${scores.meta.notice ?? 'unknown reason'}) — showing ${scores.meta.origin} scores`)
    }
    const rows = buildRows(data, scores)

    if (flags.json) {
      this.log(JSON.stringify(rows, null, 2))
      return
    }

    if (flags.web) {
      await startServer({rows, benchMeta: scores.meta, port: flags.port, log: (m) => this.log(m)})
      return
    }

    const sections = arrangeRows(rows, {order: flags.order, group: flags.group})
    this.log(renderTable(sections, {benchMeta: scores.meta}))
  }
}
