# 0010. The rulebook

- **Status:** accepted, 0.2.3
- **Context:** Rulebook rules fire when they should, but a fired rule stayed
  fired after its correction was compacted out of the model's context. A regex
  cannot tell a claim backed by a test run from an empty one. Negations needed
  lookbehinds that were hard to read and write. Nothing showed whether a fire
  changed what the model did next. A rule fires on the main session's finished
  answer and sends one hidden correction (`extensions/rulebook.ts`).

## Decision

A rule is a regex **plus** what would make it unnecessary: an exception in the
same sentence, a command that proves the claim, and optionally an LLM's
verdict. A rule never blocks: the regex decides, and everything else can only
narrow it, never widen it.

| ID | Rule |
|---|---|
| **RB-1** | `condition` is tested on the scanned tail of the answer as before. Each match is expanded to its sentence; `except` is tested on that sentence only, and a match there means no fire. Existing conditions fire exactly as before. |
| **RB-2** | A rule without `unless-ran` is **armed** unless its correction is still in the model's context: on the branch at or after the latest compaction's first kept entry. A compaction that drops the correction re-arms the rule. This holds after a resume, `pi -c` and a tree switch. |
| **RB-3** | A rule with `unless-ran` fires when the claim matches and no **evidence** follows the **last edit**. Both are read from the branch, so they span runs, `pi -c` and a resume. It fires at most once per run (one user prompt); there is no session-wide "fired". |
| **RB-4** | **Evidence** is a `bash` or `powershell` call (one nested in codemode included) that succeeded (not `isError`), where the `unless-ran` match is the last segment of its pipeline and is not followed by `\|\|`. `npm test \| tail` and `npm test \|\| true` are not evidence. The command read is the one that ran, not the one the model asked for. |
| **RB-5** | The **last edit** is an `edit` or `write` call, a bash output redirect to a file, or `sed -i`. Other bash writes are not counted. |
| **RB-6** | Each fire gets one **outcome** when the run settles. A rule with `unless-ran`: `acted` (evidence after the fire, in the same run), `no action` (the model had another turn and ran none), `no chance` (no turn followed: the continuation cap was reached), `aborted`. Any other rule: `replied` (another turn followed), `no chance` or `aborted`. `/rules` shows the lifetime `acted` count of an `unless-ran` rule. |
| **RB-7** | `intent` is the rule's purpose in plain English. It is optional, and required when `judge` is set. |
| **RB-8** | `judge` is `off` (default), `fire`, `act` or `both`. With **fire**, a match fires only if the judge says the sentence breaks the intent. With **act**, evidence counts only if the judge says the command and its output support the claim; it is asked only when a claim matches. With no model, a timeout (3 s fire, 6 s act, or the run is aborted), or a reply that is not yes or no, the regex and evidence result stands. A judge that fails never silences a rule. |
| **RB-9** | The judge's model is `judgeModel` in the user's `pi-keeper.json`: `provider/id`, or a bare id of any model pi knows. When it is unset or not found, the judge uses the session's current model. A rule file cannot name a model. |
| **RB-10** | `fires:` and `quiet:` lines in the frontmatter (each repeatable) are example sentences. They are checked once per file content, and a rule that breaks its own examples is skipped with the failing sentence named. |
| **RB-11** | The correction and the card quote the sentence that matched. |
| **RB-12** | Subagent children are not policed (unchanged). |
| **RB-13** | `refire: true` makes a rule fire on **every** answer that matches, with no once-per-session, once-per-run or compaction state, so it keeps nudging until the model stops. `except`, `unless-ran` and the judge still narrow it. Continuations stay capped per run (2), so a rule that keeps matching cannot loop the session. Default `false`. |

A rule file with the new fields:

```markdown
---
description: Claims that tests or checks pass need the command and its output.
intent: Do not claim tests, build or checks pass unless the command and its output are shown. A small change needs no proof.
condition: (?i)\b(all|every|full|whole)\b[^.\n]{0,40}\b(tests?|suite|checks?)\b[^.\n]{0,30}\b(pass\w*|green)\b|\b(everything works|all good|no regressions)\b
except: (?i)\b(not|never|yet|didn't|did not)\b
unless-ran: \b(pytest|npm (run )?test|make (check|test))\b
judge: off
refire: false
fires: All 26 tests pass.
fires: Everything works now.
quiet: Not all tests pass yet.
quiet: All seven stages passed in 88 s.
---
Run the command that proves the claim and quote its result line, or say plainly
that you did not run it.
```

**Limits:**
- A bash write other than a redirect or `sed -i` (`cp`, `mv`, a script) is not
  counted as an edit, so a test run before it still counts as evidence.
- A pattern that backtracks catastrophically is not caught at load time,
  because JavaScript cannot interrupt a running regex. The 20 000-character scan
  cap limits the input, and rule files are user-written or reviewed (0007).
- The judge sends text to its model's provider. Command output can try to steer
  it; see [0007](0007-trust-boundaries.md).

## Alternatives

- **Once per session for every rule.** This is the old behaviour: a correction
  that compaction dropped could never be repeated.
- **Fire until acted, for every rule.** The rule stays quiet after one test run,
  even after later edits, and firing on every turn teaches the model to ignore
  the correction. Once per run with evidence read from the branch is the
  default; `refire` (RB-13) is the opt-in for a rule that must keep nudging.
- **Test `condition` sentence by sentence.** This changes rules anchored with
  `^`/`$` and prose wrapped across lines, and abbreviations like "e.g." split
  sentences. Expanding a match to its sentence keeps existing rules unchanged.
- **An LLM judge in place of the regex.** It costs a call on every turn and gives
  different answers between runs, and `rulebook-check` cannot test it. A judge
  behind the regex costs a call only when a rule matches, about 0.2–0.7 s and a
  few thousandths of a cent on a small model.
- **Stopping the answer mid-stream for some rules.** Out of scope: it wastes the
  partial answer and fires on half sentences. A permission rule stops an action
  more reliably.
