# devinp

Pretty pricing table for [Devin](https://devin.ai) models — reads live prices
from `devin models list`, joins BenchLM coding scores, and renders a
sorted table in your terminal or a web page.

Thinking-effort variants that share a price (`low`, `medium`, `high`, `xhigh`,
`max`, …) are collapsed into one row, so you see one row per price tier — e.g.
`Claude Opus 5` and `Claude Opus 5 Fast` instead of ten near-identical rows.

## Install

```sh
npm i -g @lucasschirm/devinp
```

The package ships as a self-contained bundle — no dependencies are installed.
BenchLM scores are fetched from GitHub (once a week per machine) rather than
only from the copy inside the package, so a refreshed board does not need an
upgrade — see [BenchLM scores](#benchlm-scores).

### Requirements

- Node.js ≥ 18
- The [`devin` CLI](https://devin.ai) installed and signed in — prices come from
  your account via `devin models list --format json`. If `devin` is missing or
  not authenticated, `devinp` exits with an error (use `--source` for a saved
  snapshot).

### When `devin` fails, pages, or truncates

`devin` is an interactive CLI, and on some machines it stays interactive even
when a script calls it: the model list comes back paged ("click to show more")
and the JSON never reaches stdout, so `devinp` used to die with *"returned
invalid JSON (… 0 bytes)"*. It now works harder to get the whole document:

- **A pipe first, so `TMPDIR` cannot break anything.** The happy path captures
  `devin`'s stdout over a pipe — no scratch file, no permissions, no sandbox.
  Measured against the real CLI, the piped document is byte-identical to the
  file capture (471 855 bytes, 46 families), so the old "pipes truncate" worry
  that put a temp file first was misplaced; an unwritable or missing `TMPDIR`
  used to cost two extra `devin` runs, and a missing one even reported *"`devin`
  CLI not found in PATH"*.
- **It runs the `devin` that is actually the CLI.** A bare `devin` means "the
  first one on `PATH`", and that is not always the CLI: the Devin desktop app
  ships an Electron launcher with the same name
  (`/Applications/Devin.app/Contents/MacOS/devin`) that ignores
  `models list --format json`, prints a warning about Electron/Chromium and
  exits 0 with nothing on stdout. If your shell reaches the real CLI through an
  alias, `devin` works for you while devinp (a child process, which cannot see
  aliases) runs the launcher. So devinp first asks each candidate `--version`
  and uses the first that answers like `devin <version> (<build>)`. Candidates are
  every `PATH` entry in order, then `~/.local/bin` (where the CLI installs
  itself). A skipped candidate is named in a warning. If none qualifies, the
  bare `devin` is run as before, and if that then fails the error lists what
  each candidate printed. To fix it at the source, put the CLI first:
  `export PATH="$HOME/.local/bin:$PATH"`. (Not probed on Windows.)
- **Retries that take the terminal away from `devin`.** If an attempt yields no
  usable JSON, `devinp` runs `devin` again, each time stripping more of the
  interactive terminal off it:

  | # | stdout goes to | environment | controlling terminal |
  | - | ------------ | -------------------------------------------------------- | --------------------- |
  | 1 | pipe | yours, untouched | yes — the healthy path, one `devin` call |
  | 2 | pipe | `PAGER=cat`, `GIT_PAGER=cat`, `TERM=dumb`, `NO_COLOR=1`, `CI=1` | **none** |
  | 3 | scratch file | same | **none** |

  Spawned in its own session, `devin` cannot open `/dev/tty`: a pager or a TUI
  that paints a "click to show more" view onto the terminal has nowhere to
  draw, so the document has to come out of stdout. Nothing lands on the screen
  you are typing in, and Ctrl-C there no longer kills the lookup. The first
  attempt that parses wins, so the healthy path is unchanged.
- **The scratch file (attempt 3) walks candidate directories** — `DEVINP_TMP`,
  `os.tmpdir()`, `~/.devinp`, then the current directory — and uses the first
  one it can actually write, removing the file afterwards. Set `DEVINP_TMP` to
  pin it somewhere you control.
- Noise around the document is tolerated: ANSI colours, an update banner in
  front, or the `pass a slug to --model` hint behind are stripped before the
  JSON is parsed.
- If `devin`'s output is cut off mid-stream, `devinp` repairs the document,
  prints a warning, and renders the partial table.
- A real CLI failure (not signed in, network down) is reported as-is instead of
  being retried.
- If nothing worked, the error lists all three attempts — bytes, exit code,
  stderr, timeout — and how to feed the data in yourself. That always works,
  because a redirect or a pipe makes `devin` write the whole document in one go:
  (and if it does not, `type -a devin` lists every `devin` the shell knows —
  aliases and functions included — so you can see whether devinp is even
  talking to the CLI and not to a launcher or wrapper around it).

  ```sh
  devin models list --format json > models.json && devinp --source models.json
  devin models list --format json | devinp --source=-
  ```

## Usage

```sh
devinp                       # table sorted by best value (Bench % ÷ output price)
devinp -o=input              # cheapest input price first
devinp -o=cached             # cheapest cached-input price first
devinp -o=output             # cheapest output price first
devinp -o=bench              # highest BenchLM coding score first
devinp -o=value              # default: best Bench score per output dollar

devinp -g=family             # section the table by model family
devinp -g=price              # section by identical price tier
devinp -g=size               # section by context window size

devinp --web                 # serve an interactive page on http://127.0.0.1:4321
devinp --web --port 8080     # pick a port

devinp --source models.json  # read a saved `devin models list --format json`
devin models list --format json | devinp --source=-   # feed it straight from stdin
devinp --json                # emit normalized rows as JSON

devinp --offline             # bench scores without touching the network
devinp --refresh-bench       # ignore the 7-day bench cache, fetch now
```

### Reading the table

```
│  # │ Model           │   Ctx │ Input │ Cached │ Output │ Bench % │ Value │ Sidekick i/c/o │
│ 10 │ Gemini 3.8 Flash│ 1.05M │ $0.75 │  $0.08 │  $3.75 │  55.3%  │ 14.75 │ —              │
```

- Prices are USD per 1M tokens; columns are heat-colored green → red.
- **Value** = `Bench % ÷ output $/1M` — the score you buy per output dollar.
  Free models always show `∞` and sort first under `-o=bench` / `-o=value`,
  even without a Bench score. Paid models without a score show `—` and sort
  last.
- Markers: `β` = beta, `●` = new, magenta name = free. `Sidekick` shows the
  partner-model pricing for Fusion rows.
- Colors disable automatically when piping; `NO_COLOR` / `FORCE_COLOR` are
  respected.

## BenchLM scores

Every run tries to read the current board straight from this repository:

```
https://raw.githubusercontent.com/lucasschirm/devinp/main/data/benchlm-scores.json
```

Once a week per machine. The answer goes to the CLI cache directory
(`~/.cache/devinp/benchlm-scores.json` on Linux, `~/Library/Caches/devinp` on
macOS, `%LOCALAPPDATA%\devinp\cache` on Windows — `DEVINP_CACHE_DIR` overrides
it), and the run that fetches overlaps the `devin` lookup, so a refresh costs
no waiting. The table footer says which of the three sources produced the
numbers:

| footer | meaning |
| ----- | ------- |
| `live from GitHub` | fetched now; the cache was older than 7 days (or absent) |
| `cached 4d ago` | inside the 7-day window, so no request was made |
| `bundled with this version` | neither the network nor a cache had anything — the copy in the installed package |

Either of the last two can add `· fetch failed: <reason>` — a status line, a
timeout (the fetch has a 4 second budget, prices are what you came for), or a
body that is not a scores document. Last week's board beats an empty Bench
column, so a failure downgrades the data instead of the command, and says so
instead of presenting old numbers as live.

```sh
devinp --offline        # or DEVINP_OFFLINE=1 — never fetch; cache, then bundled
devinp --refresh-bench  # ignore the TTL and fetch now (warns if it cannot)
```

`DEVINP_BENCH_URL` points at another document — a fork, or a branch other than
`main`. The default is derived from `repository` in `package.json`, so a rename
moves the raw URL with it instead of quietly fetching someone else's numbers.

### Refreshing the board

```sh
npm run update-benchlm    # maintainers, manual — not automated
```

This fetches the [BenchLM](https://benchlm.ai/embed) leaderboard API
(`api/data/leaderboard?category=coding&limit=200` — the limit is raised from
the default 50 so the long tail of the board is included) and writes
`data/benchlm-scores.json`. Model names are matched to Devin family slugs
order-insensitively; names that still don't map are reported under `unmatched`
— add entries to `MANUAL_MAP` in `scripts/update-benchlm.js` to fix them.

**Merging the result to `main` is the whole release.** Every install reads that
file from the raw URL within a cache TTL, so a scores-only commit does not need
a new npm version (`publish.yml` ignores this path — see
[Publishing](#publishing)). Committing it is still the point: the same file is
what ships inside the tarball, and that copy is the fallback for an offline
machine, a blocked egress, and an install too old to know about the raw URL.

## Development

```sh
npm install     # installs dev deps (esbuild, oclif, fastify, ansis)
npm run build   # bundle src/ → bin/run.js + bin/command.js (self-contained)
npm run dev     # build + run
npm test        # node --test against sample/models.json
node scripts/check-pack.js  # assert npm pack excludes bench/ (runs in CI)
node scripts/check-bench-url.js  # assert the raw URL devinp reads is live (runs in CI)
```

`bin/` is generated and gitignored; `prepare`/`prepack` build it automatically
so `npm publish`, git-URL installs, and `npm link` always ship a fresh bundle.

## Publishing

`.github/workflows/publish.yml` publishes a patch release on every push to main
with [npm trusted publishing](https://docs.npmjs.org/trusted-publishers) (OIDC —
no `NPM_TOKEN`). Requires the trusted publisher to be configured on npmjs.com:
repository `lucasschirm/devinp`, workflow `publish.yml`.

It **never commits to main** — the branch ruleset requires every change to
arrive through a pull request, and a rejected release commit used to strand the
publish step that ran after it (GH013, then `npm publish` skipped). The released
version therefore lives in the npm registry and in the git tag, not in main's
`package.json`:

```sh
git ls-remote --tags origin                 # released versions
npm view @lucasschirm/devinp version       # latest published
```

The workflow takes the first patch number that is free in both places, so a tag
left behind by an older run cannot wedge it.

`bench/` is a separate Python package and `data/benchlm-scores.json` is read
from GitHub at run time, so `publish.yml` ignores both (`paths-ignore`) — a
push that changes only those files never triggers a release. A merged scores
refresh is live for every install within a 7-day cache TTL, which is the whole
point of reading it from the raw URL: see
[BenchLM scores](#benchlm-scores). Because that path ships no version, the
scores merge is checked instead: the `bench-url` job runs
`scripts/check-bench-url.js`, which fetches the very URL `devinp` uses (from
`benchUrl()` and `repository`, not a copy-pasted string) and fails unless it is
a scores document recognizably ours — non-empty, dated, and sharing at least
half its slugs with the copy in the tree. It deliberately does not ask the URL
to be as fresh as the tree: a refresh branch is ahead of main by definition.
That is the only way to notice a fallback that is silent by design.

CI (`.github/workflows/ci.yml`, `pack` job → `scripts/check-pack.js`) asserts on
pushes to `main` and on every PR that `npm pack` contents exclude `bench/`
and still ship `bin/` + `data/`. The release path itself is gated on the
same check — `publish.yml` runs it before the version bump and
`npm publish`, so a bad tarball can never be published.

## License

MIT
