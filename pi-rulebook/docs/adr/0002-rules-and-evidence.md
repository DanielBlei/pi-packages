# 0002. Rules, evidence and outcomes

- **Status:** accepted, 0.1.0; amended 0.1.1
- **Rules:** RB-1 to RB-28 have the numbers of pi-keeper's ADR 0010, where they were decided. RB-31 and up came with 0.1.1.
- **Context:** A regex cannot tell a claim backed by a test run from an empty
  one, and a correction that a compaction dropped is forgotten.

## Decision

A rule is a regex **plus** what would make it unnecessary: an exception in the
same sentence, a command that proves the claim, and what the user asked for. The regex alone decides that
there is a claim or an act; code decides whether there is evidence; an optional LLM judge
only checks that evidence. A rule blocks nothing, unless it is written to block a
command (RB-37).

| ID | Rule |
|---|---|
| **RB-1** | `condition` is tested on the scanned tail of the answer. Each match is expanded to its sentence; `except` is tested on that sentence only, and a match there means no fire. |
| **RB-2** | A rule without `unless-ran` is **armed** unless its correction is still in the model's context: on the branch at or after the latest compaction's first kept entry. A compaction that drops the correction re-arms the rule. This holds after a resume, `pi -c` and a tree switch. |
| **RB-3** | A rule with `unless-ran` fires when the claim matches and no **evidence** follows the **last edit**. Both are read from the branch, so they span runs, `pi -c` and a resume. It fires at most once per run (one user prompt, one that waited while the agent was busy included); there is no session-wide "fired". |
| **RB-4** | **Evidence** is a `bash` or `powershell` call (one nested in codemode included) that succeeded (not `isError`), where the `unless-ran` match is the last segment of its pipeline and is not followed by `\|\|`. `npm test \| tail` and `npm test \|\| true` are not evidence, and neither is a command negated with `!`. The command read is the one that ran, not the one the model asked for. A command over 4 000 characters is kept as its first and last 2 000, so that what it did still ends a request (RB-39); it is never evidence, since what was cut out could hide its exit code. The two parts add no command that the line did not run; where that cannot be told, only the start is kept. |
| **RB-5** | The **last edit** is an `edit` or `write` call, a bash output redirect to a file, `sed -i`, or a subagent call (`subagent`, `subagent_launch`): the child may have changed files, and its own calls are not seen. A redirect into temp (`/tmp`, `$TMPDIR`, the system's temp folder, a variable the line set from `mktemp` there) is no edit, unless it points into the project; a path that only has the word in it, or leaves temp through `..`, is one. Other bash writes are not counted. Edits read from the full command, even one too long to keep. |
| **RB-6** | Each fire gets one **outcome** when the run settles. A rule with `unless-ran`: `acted` (evidence after the fire, in the same run), `taken back` (no evidence, but a later reply withdrew the claim, RB-42), `no action` (the model had another turn and ran none), `no chance` (no turn followed: the continuation cap was reached), `aborted`. Any other rule: `replied` (another turn followed), `no chance` or `aborted`. `/rules` shows the lifetime `acted` count of an `unless-ran` rule. |
| **RB-7** | `intent` is the rule's purpose in plain English. It is optional; the judge reads `description` when it is missing. |
| **RB-8** | `judge` is `off` (default) or `evidence`. With `evidence`, the judge is asked only when the claim matched **and** RB-4 evidence was found, never on a match without evidence. It reads the rule's description and intent, the claim, and the **last three** commands that are RB-4 evidence since the last edit, each with the end of its output (a suite run in parts can prove a claim together), never the regexes: do these prove the claim? **yes**: no fire. **no**: the rule fires (`by: judge`). **No verdict** (no model, a 10 s timeout, also for a provider that ignores it, an aborted run, an error, a reply that is not yes or no): the rule fires (`by: no verdict`), so doubt is never silent. The request sets no temperature (reasoning models reject one) and asks a reasoning model for low effort with a small thinking budget. The judge never decides that there is a claim. The judges of one turn are asked at the same time. |
| **RB-8a** | Judge values from before RB-8 still load: `act` and `both` read as `evidence`, `fire` as `off`. A rule with none of the optional fields behaves as it did in pi-keeper. |
| **RB-9** | The judge's model is `judgeModel` in the user's `pi-rulebook.json`: `provider/id`, or a bare id of any model pi knows. When it is unset or not found, the judge uses the session's current model. A rule file cannot name a model. |
| **RB-10** | `fires:` and `quiet:` lines in the frontmatter (each repeatable) are example sentences. They are checked once per file content, and a rule that breaks its own examples is skipped with the failing sentence named. |
| **RB-11** | The correction and the card quote the sentence that matched. |
| **RB-12** | Subagent children are not policed. What counts as a child is CHILD-1 to CHILD-3 ([0003](0003-beside-pi-keeper.md)). |
| **RB-13** | `refire: true` makes a rule fire on **every** answer that matches, with no once-per-session, once-per-run or compaction state, so it keeps nudging until the model stops. `except`, `unless-ran`, the user's request, the judge and RB-42 still narrow it. Continuations stay capped per run (2), so a rule that keeps matching cannot loop the session. Default `false`. |
| **RB-14** | Every judge call leaves a `pi-rulebook-judged` entry: rule, model, answer (`yes`, `no`, `timeout`, `error`, `unclear`, `no model`, `aborted`), milliseconds and the number of proofs read. A `yes` that kept a rule quiet is recorded too, so a short timeout or a flaky model shows in the session. |
| **RB-15** | When the rulebook loads, judge settings are checked and each problem is one warning; nothing is skipped. `judgeModel` that pi does not know (it uses the session's model instead); `judgeModel` without credentials (every judged claim would fire as no verdict); `judge: evidence` on a rule without `unless-ran`, or on one that reads only commands (the judge is never asked). |
| **RB-16** | `enabled: false` turns a rule off. `/rules` still lists it, marked `off`. It never fires, has no judge warnings, and keeps shadowing a project rule of the same name, so turning off a user rule never brings a project rule to life. Values: `true` or `false`, any case; anything else skips the file. |
| **RB-17** | A rule's own judge model lives in the user's `pi-rulebook.json`, as `ruleJudgeModels: { "<rule file path>": "provider/id" }`. A rule file still cannot name one (RB-9). The key is the file's absolute path, so a user rule, a project rule of the same name and the same name in another repo never share a model. A rule's model is its entry, then `judgeModel`, then the session's model. An entry pi does not know is **no model**, so the rule fires as no verdict and is warned about (RB-15); it never falls back silently to another provider. An entry whose file is gone does nothing. |
| **RB-18** | `/rules` changes `enabled`, `on`, `action`, the request mode (RB-41), `judge`, `refire`, `description` and `intent` by rewriting that one frontmatter line: the first line with that key, matched in any case; a missing key gets a new line before the closing `---`, but only when the value is not the default; an empty `intent` removes its line. Comments, examples, the body, line endings and a BOM stay as they were. Nothing is written when: the file changed since `/rules` read it; it is not a regular file inside its rules folder (no symlinks); the value has a control character or line break; the new text does not parse, or parses to a different value; `description` is empty; `judge: evidence` is set on a rule without `unless-ran`; or `action: block` would be left on a rule that does not read commands. Every folder between the project root (or the agent folder) and the file must be a real folder, not a link; their identities are pinned at the check and compared again right before the rename, which is refused if one changed. Node cannot write relative to a held folder handle, so a swap in the moment between that last check and the rename is not caught. The read, check and write happen in one synchronous step, and the file keeps its mode. Each change leaves a `pi-rulebook-edited` entry: rule, key, old and new value. |
| **RB-19** | A project rule changed through `/rules` stays approved: the new content's hash is approved for this session and recorded in the trust store, since the user made the change. A rule changed any other way, by the model included, needs the review again. |
| **RB-20** | Regexes, examples and the body are not edited in `/rules`. **Rewrite the match…** sends the model a request to edit that rule file and test it, from its own **Ask the model** tab, since it leaves the panel (the user's words fenced as data). **New rule…** sends `/new-rule <words>`. Both wait as a follow-up while the agent is busy. |
| **RB-21** | `/rules` is a list; Enter opens one rule as a settings panel; Esc goes back to the list, which is read again; Esc there closes. `/rules <name>` opens the panel directly. Outside a TUI, `/rules` prints text as before. Each screen takes the dialog lock on its own, so a permission prompt waits for one screen at most. |
| **RB-22** | **Stats.** `<agent dir>/pi-rulebook/rule-stats.json` (0600), kept like `rule-fires.json`: a user rule across projects, a project rule per project. Per rule: fires, by cause (regex, judge, no verdict); outcomes (RB-6); judge answers with total and longest milliseconds; fires per session model (`provider/id`); and the **last 10 fires**: time, quoted sentence, cause, model, judge answer, outcome. It is updated once per turn end and once when the run settles, and never fails a fire. Counts start from the imported figures (FILE-5); `rulebook-report` reads the whole history. The fired record in the session also gets `model`. |
| **RB-23** | The rule panel gets a **Stats** tab that reads RB-22: counts, the share of an `unless-ran` rule's fires that ended in `acted` or `taken back`, judge answers and timings, models, and the last fires with their outcomes. It reads the file only, never the sessions. |
| **RB-24** | `npm run rulebook-report` reads the fired, judged and outcome entries of every session (`--dir`, `--json`, `--rule`) and prints the same per-rule figures for the whole history, with each fire's model taken from the answer that fired. Events are ordered by their own time, not by file path; an entry copied into a fork is counted once, by its id; an outcome is matched to its fire by the fire's id (`at#rule`), and an outcome entry from before the id was kept matches the newest unsettled fire. Read-only. |
| **RB-25** | **Regex check.** When an `edit` or `write` call targets a rule file (a `.md` file in one of the four rule folders, FILE-2), the new text is compared with the old on **recent replies**: the assistant's answers, and for a rule on commands the shell commands, of the 100 most recently changed session files, up to 2 000 of each, read once per minute at most; with a session folder of the user's own, only that folder, and none without a session file. The comparison runs in a child process with a 5-second deadline, loaded through pi's own jiti, so it runs from a checkout and from an npm install alike; it starts only when the runtime is node, since a compiled pi would start pi itself with those answers as its prompt; the condition in a proposed rule file is the model's, not the user's, so a pattern that backtracks catastrophically cannot block the turn, it only loses its check lines. It reports the answers that **start** and **stop** firing (a few quoted sentences each), how many fire under both, and, for a new rule, how many it would fire on. It first says that the rule loads and how many of its own examples pass. A new text that would not load reports why instead. Whether the user had asked (`unless-asked`, `when-asked`) is not part of it, and it says so. Nothing is blocked. |
| **RB-26** | The check is shown in two places, both after the write: to the model, appended to the edit's result; and to the user as a `pi-rulebook-probed` card after the write. A check its deadline cut short, or that could not run, says so in both, in place of its lines. A file written by bash (a heredoc, `cp`) is not checked; that is a limit. |
| **RB-27** | **Review the rule…** in the rule panel sends the model the rule file, its RB-22 figures and its last fires, and asks it to propose changes to `condition`, `except`, `unless-ran`, the request and the examples, with reasons from those fires, and to save nothing until the user agrees. Like RB-20, the request waits for the current run. |
| **RB-28** | `on` names what a rule reads: `reply` (the finished answer), the default, `command` (the shell commands the model runs), or both as a list. `answer`, the name in 0.1.0, still means `reply`. Any other value skips the file and names the problem. `fires:` and `quiet:` examples are read as each thing the rule reads. |
| **RB-29** | Matching a rule has a **deadline** of 1 second. A rule whose pattern runs longer on one text does not fire on it, and is then left out with a problem line until its text changes or pi restarts. An `unless-ran` pattern that meets it is no evidence. The deadline is for one text: a long session is many texts, and does not count as slow. |
| **RB-30** | A rule file is a plain file of at most 256 KB, or a link to one. Anything else is a problem and is not opened: a link to a device never ends. |
| **RB-31** | **Nothing 0.1.0 wrote stops working.** A rule file of 0.1.0 loads unchanged and fires on the same answers. A new field is optional, and no field or value is removed: a renamed value is still read (RB-28). Session entries and the files in the agent folder only gain optional fields or new types, so nothing is migrated and an approved project rule stays approved. A session with no rule that uses a new field gets no new entries. |
| **RB-32** | **What the user typed** is the text of pi's `input` event, before skills and templates expand, from the user or an RPC client and never from an extension. It is kept as a `pi-rulebook-asked` entry when pi **delivers** the message: a queued one says nothing before that, and nothing at all when it was taken back or cannot be told apart. Every message queued during a compaction counts, and so does one that pi put a note about an image under. The entry is written only while a loaded rule has `unless-asked` or `when-asked`, says when the message steered running work, and holds up to 8 000 characters, half from each end. |
| **RB-33** | `unless-asked` is a regex for a **request**. It is tested on each clause of a typed message, as written and again without the words in front of the action ("ok", "please", "let's", "can you"). A clause where a negation comes before the match, or that matches once its negation is removed, is a **refusal**. The latest clause that asks or refuses decides, over the whole branch, compacted messages included. While a request stands, the rule does not fire. Code blocks and quoted lines (`>`) are not read. |
| **RB-34** | A bare "yes" is a request, and a bare "no" a refusal, when the end of the model's previous answer offers the action ("Shall I commit?", "if you want me to commit"). It answers the last question, or the last offer when no question comes after it: a "yes" to "Shall I fix the typo?" allows no commit offered before. A sentence that offers two things is an offer only of what both name. A casual "ok" or "sure" counts only when the message says nothing else. |
| **RB-35** | `asked:` and `not-asked:` lines (each repeatable) are example messages for `unless-asked` or `when-asked`, checked like RB-10. Without either they are a problem that skips the file. |
| **RB-36** | `on: command` reads every `bash` or `powershell` line, one nested in codemode included. `condition` must match from the **start of a command** the line runs: each one of a list, pipe, subshell or loop, inside `$(…)`, `bash -c` (also `-ce` or `-c --`), `eval`, a heredoc or here-string (`<<<`) a shell reads, or a substitution in a heredoc whose end word is not quoted. It is tried as written and without launchers, `sudo`, the program's folder and git's own options, so `git commit` matches `rtk git -C dir commit`. Quoted text and other heredoc bodies only mention a command. `except` is tested on that command without its arguments of several words, so a commit message cannot excuse the commit. A line, or a script inside it, that cannot be read is split loosely, without its quoted text: doubt fires. |
| **RB-37** | `action: block` needs `on: command`. The command does **not run**, and the model gets the rule's body as the reason, with what would let it run: a request (RB-33) or evidence (RB-3). Evidence from before does not count when the same line edits (RB-5) before the command, or when a call that edits was started in the same batch and has not finished; a redirect on the command itself, or after it, is no such edit. Every call is checked, whatever fired before; the first one blocked in a run is the fire that is recorded and counted. The judge is not asked. If the check itself fails, the command runs and one warning says so. |
| **RB-38** | `action: correct`, the default, never stops a command. One that ran and matched is corrected when its turn ends, in words about the command and not the message, with the once-only state of RB-2, RB-3 and RB-13. Evidence can come from the same line, when it ran before the command and the line edits nothing before the command (`npm test && git commit`). The judge is not asked about a command. A command that did not run, because another extension or the user denied it, is not corrected. |
| **RB-39** | **A request lasts until it is used.** After a command that the rule's `condition` matches (RB-36) succeeded, the next typed message ends the request, unless it asks again. |
| **RB-40** | **One correction per act.** A rule that blocked a command, or corrects one, does not also fire on the answer of that turn. |
| **RB-41** | `when-asked` is the opposite of `unless-asked`: the rule applies **only when the user asked**, for "I asked for X and it did Y". It is read as RB-33 and RB-34 say, but only in the message being worked on: a new message that does not ask ends it, also one that an extension sent (kept as an entry without its text); one that steers the running work does not. A rule has one of the two; a file with both is skipped. `/rules` switches between them by changing the key in front of the regex. A message never makes a rule fire by itself. |
| **RB-42** | **Taking a claim back is not a new claim.** In a reply that follows a rule's correction in the same run, a sentence that quotes the claim to withdraw it ("I claimed all tests pass, but I ran nothing") does not fire that rule. Any other sentence of the reply is matched as usual. The fire's outcome is `taken back` when the reply no longer breaks the rule and withdraws the claim or says that nothing was run. Read in English; doubt fires. |

How one rule is decided when a turn ends:

```mermaid
flowchart TD
    A[Turn ends: the model's answer] --> B{condition matches the end of the answer?}
    B -- no --> N[Nothing happens: no correction, no LLM call]
    B -- yes --> C{except matches that sentence?}
    C -- yes --> N
    C -- no --> D{Already fired? plain: correction in context; unless-ran: this prompt}
    D -- yes --> N
    D -- no --> K{Does what the user asked keep it quiet? RB-33, RB-41}
    K -- yes --> N
    K -- "no, or it reads no request" --> E{Rule has unless-ran?}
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

How a command is decided:

```mermaid
flowchart TD
    A[The model runs a shell line] --> B{A command in it matches at its start, and except does not?}
    B -- no --> N[It runs]
    B -- yes --> C{Does what the user asked keep the rule quiet, or is there evidence?}
    C -- yes --> N
    C -- no --> D{action}
    D -- block --> E[It does not run; the model reads the rule as the reason]
    D -- correct --> F[It runs; when the turn ends, a hidden correction unless one is in context]
```

A rule file with the optional fields:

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
- Requests are read in English, by their words (RB-33). "Ship it" asks for a commit
  only if the regex says so, and an unusual refusal can be missed. Doubt fires.
- `block` is a guardrail, not a permission system. A script that commits, a shell fed
  through a pipe (`cat x | bash`), an alias and a subagent are not seen. A command the
  user runs with `!` is the user's.
- Beside pi-keeper, an approval in its dialog is not a request here: when pi-keeper
  loads first, a command approved there can still be blocked.
- `npm test && git commit` is stopped by a blocking rule with `unless-ran: npm test`: the evidence is
  recorded when the line has finished.
- A request made before the rule existed, or before 0.1.1, was not recorded, so it
  does not count.
- A bash write other than a redirect or `sed -i` (`cp`, `mv`, a script) is not
  counted as an edit, so a test run before it still counts as evidence.
- A background subagent that edits after the parent's next test is not seen:
  its launch counted as an edit, but nothing marks the later change.
- A pattern that backtracks catastrophically is found when it meets a text that
  triggers it, not when the file loads. It holds pi for one second, once
  (RB-29). The regex check (RB-25) may say so before.
- Two pi processes sharing an agent directory can lose a statistics update
  (RB-22): the read-modify-write is atomic but not locked, so one process's
  write can overwrite the other's. The counts are advisory; a lost update
  stays lost, and the next fire writes fresh counts.
- The regex check runs after the write. pi-keeper's approval dialog could show it
  before; that preview left with the split. No rule is read before the next turn ends.
- The evidence parser is smaller than pi-keeper's and differs only toward
  firing (`tests/fixtures/shell-lines.ts` lists the lines). `command -v npm test`
  runs no test. A test under `strace`, `ionice`, `taskset`, `chronic`, `busybox`,
  `chrt`, `unshare`, `nsenter` or `systemd-run` is not seen as one.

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
  different answers between runs, and example lines cannot test it.
- **A judge that confirms every fire** (`judge: fire`, briefly in 0.2.3 before
  release). It is a call on nearly every fire, and it lets the LLM overrule the
  regex on whether there is a claim. The evidence judge is asked only in the rare
  case where a test passed after a claim, and only fills the gap a command's
  shape cannot: whether the test that ran covers what was claimed
  (`pytest tests/test_one.py` against "all tests pass").
- **A rule that fires on the user's message** (`on: prompt`, tried and removed before
  0.1.1). It sent guidance before anything went wrong, which a skill or an AGENTS file
  does. What the user typed decides whether a rule applies; it is not a violation.
- **One lifetime for both kinds of request.** `unless-asked` stands until used, or the user
  would have to repeat it. `when-asked` cannot: one "give me a command" would keep the
  rule firing for the rest of the session.
- **An approval in a permission dialog as a request.** It would tie the package to one
  permission extension (BASE-4), and "allow this command" is a weaker statement than
  asking for it.
- **Correcting a command before the turn ends.** The model reads a correction on its next
  request either way; only `block` changes what happens.
- **Stopping the answer mid-stream for some rules.** Out of scope: it wastes the
  partial answer and fires on half sentences. A permission rule stops an action
  more reliably.
