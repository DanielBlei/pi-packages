# pi-keeper development

Contributor notes: the test suites, the scripts, the type check and the repository layout. The user guide is [guide.md](guide.md).

## Working from a checkout

Load the extension from a checkout of this repository:

```bash
# Try once without touching settings:
pi -e ./pi-keeper

# Load it for a session from anywhere with an absolute path:
pi -e /path/to/pi-packages/pi-keeper

# Or install it for all projects:
pi install /path/to/pi-packages/pi-keeper
```

## Development

```bash
npm test                 # every suite under tests/
npm run test:unit        # tests/unit: command analysis, per-mode rules, project rules, dialogs, plan approval, read and fetch grants
npm run test:integration # tests/integration: user flows against a mock pi (no pi process)
npm run typecheck        # needs the pi peer packages: from the repo root, make install, then make check
npm run lint             # Biome lint (npm run format writes the format)
npm run bench            # cost of a load, one tool call and one idle mailbox poll (docs/architecture.md, "Cost and performance")
npm run prompt-weight    # tokens this package injects per mode, and the rulebook warning (caps in tests/unit/prompt-weight.test.ts)
npm run rulebook-check   # does each installed rule fire where it should, and stay quiet where it must
npm run rulebook-fires   # how often each rule would have fired over past sessions (--evidence: was it backed?)
```

The test suite needs `python3` on `PATH`.

`rulebook-check` reads your installed rulebook (`~/.pi/agent/pi-keeper/rules`, or `--dir`),
runs every rule through the same matcher pi uses, and compares the result with a sample table in
`scripts/rulebook-check.ts`: sentences the rule must fire on, and legitimate ones it must leave
alone. Add a sample before you widen a pattern; a sample that cannot be satisfied means the rule
wants a judge, not a regex.

`npm run bench` prints numbers and fails on nothing; `tests/unit/perf.test.ts`
holds the same counts as budgets, so a regression breaks `npm test`.

From the repo root, `make check` runs the type check, the linter, the format check and
the tests for every package: run it before a push, since CI runs the same. In pi-keeper, `npm run check:charts` validates the Mermaid charts in
`docs/` with Mermaid's own parser (run `make` at the repository root to list every target).

pi host packages and `typebox` are `peerDependencies` only; bundling them
creates duplicate registries. There is no build step: pi loads TS via `jiti`,
and `tsconfig.json` is for type checking only. The scripts pass explicit
globs, so helpers in `tests/mocks/` never run as tests.
The rules are [ADR 0001](adr/0001-ground-rules.md) and, for subagents,
[ADR 0009](adr/0009-subagents.md). A behaviour change edits the table, adds a case that must ask and one that must still run to
`tests/fixtures/policy-cases.ts` (each cites a rule ID), and updates the guide. A
new rule, prompt or grant names the harm it guards against (Lose, Leak, Reach or
Disarm).

`tests/integration/intent.test.ts` is the intent shield: one `describe` per
user-facing promise, asserting only what the user sees; it changes only when
the intent changes.

Every permission decision and dialog answer is appended to the session log
as a `pi-keeper-permission` entry (never sent to the model). The scripts read
sessions written by this version. Read the flow back with the readers in the
repository's [`scripts/`](../scripts/)
directory (they are not in the npm package; run them from a checkout):

```bash
python3 scripts/extract_flow.py --latest     # newest session
python3 scripts/extract_flow.py <session.jsonl> [--json] [-v]
python3 scripts/extract_flow.py --stats ~/.pi/agent/sessions   # one aggregate per model
python3 scripts/extract_flow.py --failures <session.jsonl> [--json] [-v]
                                               # tool-calling failure scorecard: the session
                                               # AND its subagent children
python3 scripts/aggregate_failures.py ~/.pi/agent/sessions      # failures across ALL conversations
python3 scripts/aggregate_failures.py --latest 20               # …or the 20 newest
python3 scripts/measure_cd.py [--since 2026-11-08]              # bash calls opening with `cd`, parent vs child
python3 scripts/measure_context.py [--since 2026-11-08]         # branch/date-probe bash calls and mode-message deliveries, parent vs child
python3 scripts/measure_loops.py [--since 2026-11-08]           # runs of consecutive identical tool calls (same tool, same input), by length/result/ender, plus the loop-detection gate number, parent vs child
```

`--stats` aggregates per model: asks by matcher, approval rate, plan outcomes
and denies. What is still open is in
[challenges.md](challenges.md); the rulebook's operator notes — where a rule lives,
why it fired or did not — in [rulebook.md](rulebook.md).

### Baselines

Numbers the changelog's claims rest on — 30-day windows over this machine's
sessions; redo each with `--since <date>`:

- `measure_context.py`, before the branch/date lines: 0.0 whole-purpose branch/date probes per 100 bash
  sessions; 2.89 mode deliveries per parent session, 1.02 rules deliveries per child session.
- `measure_context.py`, before `pi -c` reused the recorded scratch dir (it splits continued from
  single-process parents): 0.279 mode deliveries per prompt for continued parents against 0.222 for
  single-process ones; after the fix the two should match.
- `measure_cd.py`, before the prompts stated the fresh-shell fact: about half of bash calls opened with
  `cd` into the session cwd, and the earlier instruction did not move that number.
- `measure_loops.py` (2026-12-09): 12 runs of 2+ identical calls across 475 sessions — 8 of them
  `exit_plan_mode` retries — and none with identical results. Runs of 3+ with identical results: 0.00
  per 100 sessions against a gate of over ~2, so loop detection (ideas item 6) was dropped.
- `$(…)`, `if` and `while read` (2026-12-22, 0.2.3 against the release after it): of the 47 command forms
  that `substitution.test.ts` and `blocks.test.ts` expect to run in default and plan, 1 ran in 0.2.3 and 47
  run now. This counts forms covered, not prompts saved: `replay` over 11 local sessions gave 10 asks in
  168 bash decisions on both trees, too few to show a difference either way.

## Replaying a session

`scripts/replay.ts` re-decides every recorded bash command of a session (and of its direct
subagent children) with the decision code of a given tree, so a change to the rules can be
measured on real work. It is dev-only and reads private sessions, so its output stays out of
the repository: `--out` inside a git repository is refused, and the default is
`$TMPDIR/pi-keeper-replay-<timestamp>/`. Rows hold keys, modes and rule names, never commands.

```bash
# one process per tree; <tree> is a package dir (the working tree, or an export of extensions/, prompts/, package.json)
mkdir -p /tmp/baseline && ln -s "$PWD/../node_modules" /tmp/baseline/node_modules  # the export imports pi's packages
git -C .. archive <ref> pi-keeper/extensions pi-keeper/prompts pi-keeper/package.json | tar -x -C /tmp/baseline
npm run replay -- run --session <parent.jsonl> --code /tmp/baseline/pi-keeper --out /tmp/old.jsonl
npm run replay -- run --session <parent.jsonl> --code . --out /tmp/new.jsonl
npm run replay -- compare /tmp/old.jsonl /tmp/new.jsonl [--fixture tests/fixtures/policy-engine.ts]
```

`compare` prints each row (`key | origin | old -> new | old reason`), the totals (recorded
dialogs, old dialogs recomputed with each disagreement listed, new dialogs), the flips grouped
by old reason, the rows that became allow, and then runs the `guard` fixture entries on
both trees, in each mode an entry guards. It exits 1 when a guard entry loosens (`ask` or `deny`
becomes `allow`, or `deny` becomes `ask`); flips of the session's own rows are listed only. It warns
when the two runs have different environment fingerprints (node, platform, tmpdir, env names, project
rules).

What the replay cannot know: the first count decides every row with no session grants (the
self-check shows where that differs from what happened). A second, labelled count applies the
grants recorded in the `grant` field of choice rows; logs without the field give only the
prefix grants parsed from the recorded choices. Fetch-host and tool grants are not applied,
and a removal in `/permissions` is not logged. A background ask is paired with the
child call whose command, redacted and shortened like the log's `target`, equals the
recorded target; ambiguous or missing pairs are listed and left out of the counts. The scratch
dir comes from the session's `Scratch dir:` message, or from the single
`<tmpdir>/pi-keeper-XXXXXX` prefix in its commands.

## Layout

The module map, event flow, state inventory and "how to change X" cheat sheet
are in [architecture.md](architecture.md); the reasoning and threat
model are in the [ADRs](adr/README.md); the open challenges
are in [challenges.md](challenges.md).

Directories: `extensions/` (wiring, tables, rules, UI, subagent glue), `prompts/`, `docs/`, `tests/` (`unit/`, `integration/`, `mocks/`) and `scripts/`.
Docs in `docs/`: guide.md, development.md, architecture.md, adr/, challenges.md, rulebook.md and smoke-background-asks.md.
