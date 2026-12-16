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
same sentence, and a command that proves the claim. The regex alone decides that
there is a claim; code decides whether there is evidence; an optional LLM judge
only checks that evidence. A rule never blocks.

| ID | Rule |
|---|---|
| **RB-1** | `condition` is tested on the scanned tail of the answer as before. Each match is expanded to its sentence; `except` is tested on that sentence only, and a match there means no fire. Existing conditions fire exactly as before. |
| **RB-2** | A rule without `unless-ran` is **armed** unless its correction is still in the model's context: on the branch at or after the latest compaction's first kept entry. A compaction that drops the correction re-arms the rule. This holds after a resume, `pi -c` and a tree switch. |
| **RB-3** | A rule with `unless-ran` fires when the claim matches and no **evidence** follows the **last edit**. Both are read from the branch, so they span runs, `pi -c` and a resume. It fires at most once per run (one user prompt); there is no session-wide "fired". |
| **RB-4** | **Evidence** is a `bash` or `powershell` call (one nested in codemode included) that succeeded (not `isError`), where the `unless-ran` match is the last segment of its pipeline and is not followed by `\|\|`. `npm test \| tail` and `npm test \|\| true` are not evidence. The command read is the one that ran, not the one the model asked for. A command is kept up to 4 000 characters; a longer one is never evidence, since what was cut off could hide its exit code. |
| **RB-5** | The **last edit** is an `edit` or `write` call, a bash output redirect to a file, `sed -i`, or a subagent call (`subagent`, `subagent_launch`): the child may have changed files, and its own calls are not seen. Other bash writes are not counted. Edits read from the full command, even one too long to keep. |
| **RB-6** | Each fire gets one **outcome** when the run settles. A rule with `unless-ran`: `acted` (evidence after the fire, in the same run), `no action` (the model had another turn and ran none), `no chance` (no turn followed: the continuation cap was reached), `aborted`. Any other rule: `replied` (another turn followed), `no chance` or `aborted`. `/rules` shows the lifetime `acted` count of an `unless-ran` rule. |
| **RB-7** | `intent` is the rule's purpose in plain English. It is optional; the judge reads `description` when it is missing. |
| **RB-8** | `judge` is `off` (default) or `evidence`. With `evidence`, the judge is asked only when the claim matched **and** RB-4 evidence was found, never on a match without evidence. It reads the rule's description and intent, the claim, and the **last three** commands that are RB-4 evidence since the last edit, each with the end of its output (a suite run in parts can prove a claim together), never the regexes: do these prove the claim? **yes**: no fire. **no**: the rule fires (`by: judge`). **No verdict** (no model, a 10 s timeout, an aborted run, an error, a reply that is not yes or no): the rule fires (`by: no verdict`), so doubt is never silent. The request sets no temperature (reasoning models reject one) and asks a reasoning model for low effort with a small thinking budget. The judge never decides that there is a claim. |
| **RB-8a** | Judge values from before RB-8 still load: `act` and `both` read as `evidence`, `fire` as `off`. A rule written before 0.2.3 (no new fields) behaves exactly as before. |
| **RB-9** | The judge's model is `judgeModel` in the user's `pi-keeper.json`: `provider/id`, or a bare id of any model pi knows. When it is unset or not found, the judge uses the session's current model. A rule file cannot name a model. |
| **RB-10** | `fires:` and `quiet:` lines in the frontmatter (each repeatable) are example sentences. They are checked once per file content, and a rule that breaks its own examples is skipped with the failing sentence named. |
| **RB-11** | The correction and the card quote the sentence that matched. |
| **RB-12** | Subagent children are not policed (unchanged). |
| **RB-13** | `refire: true` makes a rule fire on **every** answer that matches, with no once-per-session, once-per-run or compaction state, so it keeps nudging until the model stops. `except`, `unless-ran` and the judge still narrow it. Continuations stay capped per run (2), so a rule that keeps matching cannot loop the session. Default `false`. |
| **RB-14** | Every judge call leaves a `pi-keeper-rule-judged` entry: rule, model, answer (`yes`, `no`, `timeout`, `error`, `unclear`, `no model`, `aborted`), milliseconds and the number of proofs read. A `yes` that kept a rule quiet is recorded too, so a short timeout or a flaky model shows in the session. |
| **RB-15** | When the rulebook loads, judge settings are checked and each problem is one warning; nothing is skipped. `judgeModel` that pi does not know (it uses the session's model instead); `judgeModel` without credentials (every judged claim would fire as no verdict); `judge: evidence` on a rule without `unless-ran` (the judge is never asked). |

How one rule is decided when a turn ends:

```mermaid
flowchart TD
    A[Turn ends: the model's answer] --> B{condition matches the end of the answer?}
    B -- no --> N[Nothing happens: no correction, no LLM call]
    B -- yes --> C{except matches that sentence?}
    C -- yes --> N
    C -- no --> D{Already fired? plain: correction in context; unless-ran: this prompt}
    D -- yes --> N
    D -- no --> E{Rule has unless-ran?}
    E -- no --> F1[FIRE by: regex]
    E -- yes --> G{Evidence after the last edit? RB-4}
    G -- no --> F1
    G -- yes --> H{judge: evidence?}
    H -- no --> Q[Quiet: the evidence stands]
    H -- yes --> J[[Ask the judge: rule, claim, last 3 proofs with output ends]]
    J -- yes --> Q
    J -- no --> F2[FIRE by: judge]
    J -- "no answer: 10 s timeout, error, no model, unclear" --> F3[FIRE by: no verdict]
    F1 --> R[Hidden correction + card quoting the sentence; outcome when the run ends]
    F2 --> R
    F3 --> R
```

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
- A background subagent that edits after the parent's next test is not seen:
  its launch counted as an edit, but nothing marks the later change.
- A pattern that backtracks catastrophically is not caught at load time,
  because JavaScript cannot interrupt a running regex. The 20 000-character scan
  cap limits the input, and rule files are user-written or reviewed (0007).
- The judge sends the claim, the command and the end of its output to its
  model's provider. Command output can try to steer it into a "yes"; see
  [0007](0007-trust-boundaries.md).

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
  different answers between runs, and `rulebook-check` cannot test it.
- **A judge that confirms every fire** (`judge: fire`, briefly in 0.2.3 before
  release). It is a call on nearly every fire, and it lets the LLM overrule the
  regex on whether there is a claim. The evidence judge is asked only in the rare
  case where a test passed after a claim, and only fills the gap a command's
  shape cannot: whether the test that ran covers what was claimed
  (`pytest tests/test_one.py` against "all tests pass").
- **Stopping the answer mid-stream for some rules.** Out of scope: it wastes the
  partial answer and fires on half sentences. A permission rule stops an action
  more reliably.
