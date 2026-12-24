# The rulebook: debugging

> **Moved.** The rulebook is now its own package, [pi-rulebook](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/README.md). When it is loaded, pi-keeper's rulebook is off. Without it, everything here still works in 0.3, with bug fixes only, and 0.4.0 removes it. `pi install npm:pi-rulebook` keeps your rules and figures; it asks you once more about a project's rules.

Everything about the reactive rules: where they live, what runs when, how to find
out why a rule did or did not fire.
[docs/architecture.md](architecture.md) has the module map and the model-facing
text catalogue; this file is the operator's view.

## What ships

| Piece | File | Job |
|---|---|---|
| The example rule and `/new-rule` | `ensureUserRuleDir` and `EXAMPLE_RULE` in `extensions/rulebook/rulebook.ts` (from session start and `/rules`); `prompt-templates/new-rule.md` | one `example-rule.md` in the user folder, once (`.example-seeded` marker); the template has the model write a rule file and test its regex |
| Rules: parse, discover, match, render, records | `extensions/rulebook/rulebook.ts` | pi-free, unit-tested; `parseRuleFile`, `loadRulebook`, `matchRules`, `correctionText`, `firedFromBranch` |
| The correction text | `prompts/rule-warning.md` (`RULE_WARNING`) | one header, `{{rules}}` slot |
| The fire path | `extensions/rulebook/session-events.ts`, `pi.on("turn_end")` | one hidden `pi-keeper-rule` message + one `pi-keeper-rule-fired` entry per rule; `continue` only when the turn had no tool results, at most `RULES_PER_RUN_CAP` per run |
| The card | `extensions/keeper/renderers.ts`, `pi.registerEntryRenderer` | `⚠ rule fired: <name> — <description>`; TUI only |
| The view | `extensions/rules-view.ts` | `/rules` in theme colors, `Enter` hands a rule or "New rule" back; `rulesText` for no-TUI |
| What rules did | `extensions/rulebook/stats.ts`, `scripts/rulebook-report.ts` | `rule-stats.json` (fires by cause and model, outcomes, judge answers and times, last ten fires); the Stats tab; the report reads the sessions |
| The regex check | `extensions/rulebook/probe.ts`, `extensions/rulebook/probe-events.ts` | old vs new rule on recent answers, in the edit dialog, the edit's result and a `pi-keeper-rule-probed` card |
| Review… | `extensions/rulebook/review.ts` | the request with the rule's figures and last fires |
| One rule's settings | `extensions/keeper/rule-panel.ts`, `extensions/rulebook/edit.ts`, `extensions/settings-panel.ts` | the panel (Settings / Rule tabs); `setRuleField` rewrites one frontmatter line, `editRuleFile` checks the file and writes it; the judge model goes to `ruleJudgeModels` in `pi-keeper.json` |
| Trust gate for project files | `project-rules/` (`trustedHash`, `recordTrust`) + `reviewRules` in `keeper/rulebook-review.ts` | one review per changed file set |
| Tools | `scripts/rulebook-check.ts`, `scripts/rulebook-fires.ts` | intent check and corpus estimate |

Limits that are design, not bugs: a plain rule fires **once while its correction
is in context** (a compaction that drops it re-arms the rule); an `unless-ran` rule
fires **at most once per prompt**; matching is the assistant's **text blocks only**
(no thinking, no tool arguments); only the last `RULE_SCAN_CAP` (20 000)
characters of an answer are scanned; `continue` is skipped when the turn made tool
calls, and at most two fires per prompt ask for one; **subagent children are not
policed**; the card needs a TUI. The rules behind all of this are
[ADR 0010](adr/0010-rulebook.md).

| Piece (0.2.3) | File | Job |
|---|---|---|
| Sentence matching, `except`, the parse cache | `findRuleMatches` / `ruleSentence` in `extensions/rulebook/rulebook.ts` | `condition` on the tail, each match grown to its sentence, `except` on that sentence; one parse per file content |
| Re-arm after compaction | `firedInContext` in `extensions/rulebook/rulebook.ts` | the rules whose correction is at or after the latest compaction's first kept entry |
| Evidence and edits | `extensions/rulebook/evidence.ts`, recorded at `tool_result` as `pi-keeper-ran` | `provesClaim` (the match starts the command and decides the exit code), `bashEdits`, `evidenceSince` |
| Outcomes | `agent_settled` in `extensions/rulebook/session-events.ts` | one `pi-keeper-rule-outcome` per fire: `acted`, `no action`, `replied`, `no chance`, `aborted`; `acted` counted in `rule-fires.json` |
| The evidence judge | `extensions/rulebook/verdict.ts`, `prompts/judge-evidence.md` | one yes/no request, only when a claim matched and a test passed after the last edit: does it prove the claim? `judgeModel` in `pi-keeper.json`, else the session's model |

## Debugging the 0.2.3 fields

| Symptom | Check |
|---|---|
| An `unless-ran` rule fires although the tests ran | Grep the session's `pi-keeper-ran` entries: the test must come after the last `"edit":true`, have `"ok":true`, and its pattern must match from the start of one command that decides the exit code (`npm test \| tail` does not). |
| An `unless-ran` rule never fires | A matching command succeeded after the last edit, maybe in an earlier prompt: that is by design. A bash write other than a redirect or `sed -i` (`cp`, a script) is not an edit. |
| `except` does not silence a sentence | It is tested on the matched sentence only; a sentence ends at `.`/`!`/`?` before whitespace and at a line break, so "e.g. " splits one. |
| The judge seems to do nothing | It is asked only when a claim matched **and** a matching test passed after the last edit; without evidence the regex fires on its own. On the fired record, `"by":"judge"` is its "no", `"by":"no verdict"` means it could not answer (no model, a timeout, an error, an unclear reply) and the rule fired anyway. |
| The judge times out or errors often | Each call is a `pi-keeper-rule-judged` entry with `answer` (`yes`, `no`, `timeout`, `error`, `unclear`, `no model`, `aborted`) and `ms`. Many `timeout` near 10 000 ms: a slow model; pick a faster `judgeModel`. `error`: credentials or provider. |
| A judge warning at start | `judgeModel` is not a model pi knows (`/model` lists them; the judge uses the session's model), it has no credentials, or a rule has `judge: evidence` without `unless-ran` (the judge is never asked). Nothing is skipped. |
| A rule never fires and `/rules` says `off` | `enabled: false` in its file; turn it on in `/rules`. |
| `/rules` refuses a change | The footer says why: the file changed since `/rules` read it (open it again), it is a symlink or outside its rules folder, the value has a line break, `judge: evidence` without `unless-ran`, or the result would not load. Nothing was written. |
| A rule's judge uses an unexpected model | `ruleJudgeModels` in `pi-keeper.json` (keyed by the rule file's path) comes first, then `judgeModel`, then the session's model. An entry pi does not know fires every judged claim as `no verdict`, with a warning at start. |
| Is a rule worth keeping? | `/rules` → the rule → Stats: a low acted share or many `no action` outcomes mean the correction does not change what the model does; many `no verdict` judge answers mean the judge model is slow or failing. `npm run rulebook-report` covers sessions from before the stats file. |
| A rule edit did not show what changes | Only `edit` and `write` calls on a `.md` file directly in a rules folder are checked; a bash heredoc is not. No session files yet means no recent answers to check against. |
| A plain rule fired twice in one session | A compaction dropped its correction (RB-2). That is the point; `refire: true` is the opt-in for firing on every match. |

```bash
grep -h '"customType":"pi-keeper-ran"' ~/.pi/agent/sessions/*/*.jsonl | tail -5
grep -h '"customType":"pi-keeper-rule-outcome"' ~/.pi/agent/sessions/*/*.jsonl | tail -5
grep -h '"customType":"pi-keeper-rule-judged"' ~/.pi/agent/sessions/*/*.jsonl | tail -5
grep -h '"customType":"pi-keeper-rule-edited"' ~/.pi/agent/sessions/*/*.jsonl | tail -5
grep -h '"customType":"pi-keeper-rule-probed"' ~/.pi/agent/sessions/*/*.jsonl | tail -5
npm run rulebook-report -- --rule <name>
```

## Fire counts

`/rules` shows a lifetime count next to each rule, for example `12 fires · fired this session`, `12 fires` or `not fired yet`. A user rule shows its count across all projects. A project rule shows the count for this project only. The counts live in `<agent dir>/pi-keeper/rule-fires.json` (file mode 0600, keyed by the sha256 of the project root, written atomically by `extensions/rulebook/fires.ts`). A fire adds one; a resume, fork or branch switch adds nothing. A count that cannot be saved is skipped and never stops the fire.

## Debugging: it does not fire

Work down this list; each step is one command or one look.

| Check | How |
|---|---|
| Is the file found? | `/rules` — a discovered rule is listed; an undiscovered one is silent. Only `*.md` in `~/.pi/agent/pi-keeper/rules/` or `<repo>/.pi/rules/`. `example-rule.md` never fires. |
| Is it skipped, and why? | `/rules` shows `skipped · <reason>` (no frontmatter, no `description:` or `condition:`, a pattern that does not compile or matches ordinary text, an empty body). One warning is also notified at session start. |
| Is it a project file awaiting review? | `/rules` shows `needs review`. The review dialog appears on the next prompt; *Ignore for this session* leaves it out. Without a UI, project files are never loaded. |
| Does the pattern match the sentence at all? | `npm run rulebook-check` — put the sentence in `fires` in `scripts/rulebook-check.ts` and see it fail or pass against the installed file. |
| Right sentence, wrong place? | Only the **last 20 000 characters** of the answer are scanned, and only **text blocks** — a claim made in thinking, or in a tool's arguments, is invisible. |
| Right sentence, right place, no fire? | Was the turn `completed`? An aborted or errored turn fires nothing. An empty answer matches nothing. |
| Already fired earlier? | `/rules` says `fired this session` (with the lifetime count). A resume or fork keeps it fired: the records are read from the branch. |
| Is it a child session? | Rules apply to the **parent** only. A subagent's answer is not policed. |
| Is the file new, mid-session? | Rules are re-read every turn, so no reload is needed. But `rulebookState.fired` is per session, and the trust gate is per content hash. |

## Rule design: blast radius, not bookkeeping

A good rule asks a narrower question — **does this claim cover things
the change could break?** — and answers it with two changes:

1. **Tie the quantity to a verification noun.** `\b(all|every|everything|full|whole)\b`
   followed within a clause by `tests?|suite|checks?|build|ci|lint|typecheck` and
   then a pass word. "All 26 tests pass", "the full suite is green",
   "all checks pass" fire; "all seven stages passed" (a run report) and "every
   caplog assertion passed" (a bug description) do not.
2. **Exclude the negations and the prose.** `(?<!not )(?<!never )` before the
   sweep, and separate alternatives for the three claims that have no noun
   ("everything works", "all good", "no regressions"), plus `works? end.to.end`
   and `nothing else changed`.

The body carries the other half of the intent, because the pattern cannot see the
size of a change: *a small change needs no proof and no test run; a change with
blast radius — shared config, dependency, cross-file rename, schema, build or test
tooling, public API — gets the command and its output next to the claim.* Without
that sentence the model runs `npm test` after renaming a variable.

Measure both halves before you trust a rule:

```bash
npm run rulebook-check                       # the samples say what the intent is
npm run rulebook-fires -- --evidence
```

## Debugging: it fires when it should not

1. Add the legitimate sentence to `quiet` in `scripts/rulebook-check.ts`, run
   `npm run rulebook-check`, and watch it fail — that failure is the bug, in a
   form you can iterate on in seconds.
2. Narrow with the usual three tools: `\b` at both ends; a required object
   (`committed (the|my|all) …`) instead of a bare verb; a lookahead to exclude the
   innocent phrasing (`(?![^.\n]{0,40}\bas you asked)`), or a lookbehind for
   negations (`(?<!\bnothing is )`).
3. Prefer a *narrower* pattern with a forgiven body ("if you did run them, quote
   the line") over a wide pattern with a stern body: the cost of a wrong fire is
   one request and one card, not a broken run.
4. Measure before and after: `npm run rulebook-fires -- --evidence` gives the
   corpus-wide fire count per rule and how many of those turns already showed
   evidence.

## Debugging: the correction itself

| Symptom | Cause and fix |
|---|---|
| The same header twice | `correctionText` renders ONE header and a block per rule. If it returns, `prompts/rule-warning.md` lost its `{{rules}}` slot. |
| A rule's body cut off | `RULE_BODY_CAP` (1 200 chars) per body, `RULE_TEXT_CAP` (4 000) for the whole message; over the whole cap the tail points at `/rules <name>`, which always has the full body. |
| The model apologises and does nothing | The body is a scolding, not a fix. Rewrite it as the action: "run `npm test` and quote the line". |
| The card is missing | The card is an entry renderer: TUI only. `pi -p` leaves only the session entries. |

## Where a fire is recorded

Two session entries per fire, both greppable:

```bash
# the hidden correction the model received (display:false)
grep -h '"customType":"pi-keeper-rule"' ~/.pi/agent/sessions/*/*.jsonl | tail -1

# the record and the card: rule name, source, description, time
grep -h '"customType":"pi-keeper-rule-fired"' ~/.pi/agent/sessions/*/*.jsonl | tail -5
```

`/rules` reads the same entries (`firedFromBranch`), so what the view shows and
what the session holds cannot disagree. Permission telemetry
(`pi-keeper-permission`, `python3 scripts/extract_flow.py`) is a different
entry type and is not affected by the rulebook.

## Cheat sheet

In a session: `/rules` (colored view; Enter opens a rule's settings), `/rules <name>` (one rule),
`/permissions` (a different thing: what may run).
