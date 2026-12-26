# pi-rulebook guide

This is the full guide: what a user sees and can set. The [README](../README.md) has the
short version. The exact rules, and why, are in the [decision records](adr/README.md).

- [A rule file](#a-rule-file)
- [Where rules live](#where-rules-live)
- [What happens on a match](#what-happens-on-a-match)
- [Commands](#commands)
- [Settings and files](#settings-and-files)
- [Writing a good rule](#writing-a-good-rule)
- [When a rule misbehaves](#when-a-rule-misbehaves)
- [Moving from pi-keeper](#moving-from-pi-keeper)

## A rule file

```markdown
---
description: Do not claim tests pass when they did not run.
condition: (?i)\ball tests pass\b
---
Do not claim that tests pass. Run `npm test` and quote the line that shows the
result, or say plainly that you did not run them.
```

- `description` — one line, shown by `/rules` and on the card.
- `condition` — one JavaScript regex, matched against the model's finished
  answer: its text, not its thinking or tool arguments, and only the last 20 000
  characters. A leading `(?i)`, `(?m)` or `(?s)` sets the flags.
- the body — the correction the model receives, up to 1 200 characters.

The file name, without `.md`, is the rule's name.

The optional fields:

```markdown
---
description: Claims that tests or checks pass need the command and its output.
intent: Do not claim tests or checks pass unless the command and its output are shown. A small change needs no proof.
condition: (?i)\b(all|every|full|whole)\b[^.\n]{0,40}\b(tests?|suite|checks?)\b[^.\n]{0,30}\b(pass\w*|green)\b
except: (?i)\b(not|never|yet|\w+n['’]t)\b
unless-ran: \b(pytest|npm (run )?test|make (check|test))\b
judge: off
refire: false
enabled: true
on: reply
fires: All 26 tests pass.
quiet: Not all tests pass yet.
---
Run the command that proves the claim and quote its result line, or say plainly
that you did not run it.
```

- `except` — a regex tested on the sentence that matched, only: a match there
  means no fire. "Not all tests pass yet." stays quiet; "All tests pass. I did
  not touch the docs." still fires.
- `unless-ran` — a command that proves the claim. The rule stays quiet when such
  a command succeeded after the last edit (an `edit` or `write`, a bash redirect
  to a file, `sed -i`, a subagent call), even in an earlier prompt. A redirect into
  temp (`/tmp`, `$TMPDIR`, a `mktemp` file the line made there) outside the project is no edit. A command over
  4 000 characters never counts. It must start its command and
  decide the line's exit code: `npm test | tail`, `npm test || true` and
  `npm test; echo done` do not count. Such a rule fires at most once per prompt.
- `unless-asked` — what a request from you looks like: see
  [Rules that wait for your request](#rules-that-wait-for-your-request).
- `intent` — the rule's purpose in plain English, for `/new-rule` and the judge.
- `judge` — `off` (default) or `evidence`, for an `unless-ran` rule. The regex
  alone decides that there is a claim and the code decides whether a test ran;
  the judge is asked only when both are true: do these commands and their output
  prove the claim? It covers what a command's shape cannot, such as
  `pytest tests/test_one.py` passing against "all tests pass". It reads the
  rule's description and intent, the claim, and the last three commands that
  passed the evidence check since the last edit (a suite run in parts proves a
  claim together), each with the end of its output; never the regexes. The
  output is kept only when the command ran while a judged rule could read it,
  so a test run from before `judge: evidence` was enabled is offered without
  its output — rerun it and the judge sees the tail. **yes**:
  no fire. **no**: the rule fires. **No answer** (10 s timeout, error, no model,
  an unclear reply): the rule fires too, marked `"by":"no verdict"`. Every call
  is logged as a `pi-rulebook-judged` entry (answer, model, milliseconds), so a
  timeout that is too short shows. The model is `judgeModel` in `pi-rulebook.json`
  (`"provider/model-id"`, any model pi knows), else the session's model; one
  rule can have its own, picked in `/rules`. What it reads goes to that model's
  provider. At start pi-rulebook warns, without
  skipping anything, when `judgeModel` is not a model pi knows or has no
  credentials, and when a rule has `judge: evidence` but no `unless-ran` or reads only commands. A
  small model answers in about a second for a few thousandths of a cent.
- `refire: true` — fire on every matching answer instead of once, to keep
  nudging until the model stops; the two continuations per prompt still cap it.
- `fires:` / `quiet:` — example sentences, each line repeatable. A rule that
  breaks its own examples is skipped, naming the sentence.
- `enabled: false` — the rule is off: listed by `/rules`, never fires. It still
  hides a project rule of the same name.
- `on` — what the rule reads: `reply`, what the model says (the default), `command`, the
  shell commands it runs, or `reply, command`. See [Rules on commands](#rules-on-commands).
- `action` — `correct` (default) or `block`, for a rule on commands.

### Rules on commands

With `on: command` a rule reads the shell commands the model runs:

```markdown
---
description: Do not commit before the user asks.
on: reply, command
condition: (?i)\b(git commit\b(?!-)|I'll commit|committing now)
unless-asked: (?i)(^|\b(and|then|now) )/?commit\b(?! (messages?|history|[0-9a-f]{7}))
action: block
fires: git add . && git commit -m "fix"
fires: Tests pass, committing now.
quiet: git log --grep commit
asked: Looks good, let's commit.
not-asked: Don't commit yet.
---
Do not commit yet. Say what is ready and ask.
```

- **`condition` matches from the start of a command,** each one in the line: after `&&`, in
  a pipe, in `$(…)`, in `bash -c`, in a here-string a shell reads. `sudo`, `rtk`, `timeout` and git's own options (`git -C
  dir commit`) do not hide it. Text that only mentions the command, in quotes or in a
  heredoc, does not count.
- **`except`** is tested on that command, without arguments of several words such as a
  commit message.
- **One rule for words and commands** is fine when the regexes stay short. When the words
  need many exceptions, write two files: one with `on: reply`, one with `on: command`.
- **`action: block`** stops the command before it runs. The model reads the body as the
  reason, and every retry is stopped too, until you ask or the `unless-ran` command has
  succeeded. Without either, the rule is a ban. An edit earlier in the same line, or by another
  call of the same batch, comes after that success: `echo x >> a.ts && git commit` is stopped,
  `git commit > log` is not.
- **`action: correct`** lets it run and corrects the model after it.

`block` is a guardrail, not security: a script that commits, an alias or a subagent is not
seen. To decide what may run, use a permission extension.

### Rules that wait for your request

`unless-asked` keeps a rule quiet while you have asked for the thing it is about:

```markdown
---
description: Do not announce a commit before the user asks for one.
condition: (?i)\b(I'll commit|committing now)\b
unless-asked: (?i)(^|\b(and|then|now) )/?commit\b(?! (messages?|history|[0-9a-f]{7}))
asked: Looks good, let's commit.
asked: Run the tests and commit.
not-asked: What did the last commit change?
not-asked: Don't commit yet.
---
Do not commit yet. Say what is ready and ask.
```

- **Only what you typed counts,** when it reaches the model. `/commit` counts; the text of
  the skill behind it does not, and neither does anything the model, a tool or an
  extension wrote.
- **The regex is tested on each part of your message** (split at punctuation and "but"),
  also without words such as "ok", "please", "let's" or "can you" in front. So
  `^commit` matches "ok, let's commit".
- **Your latest word wins.** "Don't commit yet" takes an earlier request back, and
  "commit, but don't push" allows one and refuses the other. A compaction loses neither.
- **A request lasts until it is used.** Once a command the rule matches has succeeded, your
  next message ends it, unless that asks again. A rule whose `condition` names no command
  keeps the request until you take it back.
- **"Yes" and "go ahead"** count when the model had just offered it: "Shall I commit?"
- `asked:` and `not-asked:` are example messages, each repeatable. A rule that misreads
  one is skipped, naming the message.

Your words are kept in the session as `pi-rulebook-asked` entries, only while a rule uses
`unless-asked` or `when-asked`. A request from before the rule existed does not count. The words around
the action are read in English.

### Rules that apply only when you asked

`when-asked` is the opposite: the rule fires only when your message asked for something and
the model did the wrong thing with it:

```markdown
---
description: When I ask for a command, show it and do not run it.
condition: (?i)\bI (just |already )?(ran|executed|tested) (it|that|the command)\b
when-asked: (?i)^(give|show|send) me (a|an|the) (command|one-liner)\b
fires: I ran it, and it works.
quiet: Here is the command for you to run.
asked: Can you give me a command to list the open ports?
not-asked: Run the tests.
---
Show the command and stop. If you did run it, say so in one line.
```

Your message is read as above, with one difference: only the one the model is working on
counts, with what you add while it works. Your next message starts afresh. A rule has
`unless-asked` or `when-asked`, not both.

A file that cannot become a rule is skipped with one warning at session start, and
`/rules` shows the reason: no frontmatter, no `description` or `condition`, a regex
that does not compile, a `condition` that matches ordinary text, an unknown value,
an example the rule breaks, or an empty body.

## Where rules live

| Folder | Whose | Loaded |
|---|---|---|
| `<agent dir>/pi-rulebook/rules/` | yours | as written |
| `<agent dir>/pi-keeper/rules/` | yours, from pi-keeper | as written |
| `<project>/.pi/rulebook/` | the project's | after a review |
| `<project>/.pi/rules/` | the project's, from pi-keeper | after a review |

`<agent dir>` is usually `~/.pi/agent`. When two folders have a file of the same
name, the one higher in the table wins, even when that rule is off. Files are read again every turn, so an
edit needs no `/reload`.

New rules go to the pi-rulebook folders. `.pi/rules/` is also read by other packages,
and several of them put every file in it into the prompt.

A project rule instructs your model, so it loads only after you reviewed it. The review
shows the whole text of every file; a long one takes more pages, and only the last page
can load them.
The review can open while you type, so Enter does nothing for half a second after a
page opens, and after you type into it; the last line then says it was ignored, and a
second Enter after a pause confirms. Arrows and Esc work at once.
A changed file is reviewed again, unless you changed it in `/rules`. Without a UI
there is no review, and an unreviewed rule stays out.

With no rule in either of your folders, pi-rulebook writes one `example-rule.md` to
copy from. It shows every field and is switched off; it does not come back after you delete it.

## What happens on a match

1. At the end of the turn the model gets one hidden message with the correction and
   the sentence that matched, and one more request to fix what it said. When the turn
   made tool calls there is no extra request: the model reads it on its next one. At
   most two extra requests follow one prompt.
2. A card appears in the transcript: `⚠ rule fired: <name> — <description>`.
3. A plain rule does not fire again while its correction is in the model's context. A
   compaction that drops it arms the rule again; a resume or a fork does not. A rule
   with `unless-ran` fires at most once per prompt.

A rule with `action: block` acts earlier: the command does not run, the model gets the reason
at once, and the card says `rule blocked a command`. No other rule blocks a call. An aborted turn fires nothing. Subagents are not checked:
their answers go to the main session, whose own answer is.

## Commands

**`/rules`** lists every rule with its source, its lifetime count and whether it fired
in this session. Enter opens one:

- **Settings** changes Enabled, Reads (`on`), On a match (`action`), My request (`unless-asked` or
  `when-asked`), Judge, Refire, Description and Intent in the rule file, one line each, and
  the rule's own judge model.
- **Ask the model** has what leaves the panel, since the model answers in the chat.
  **Rewrite the match…**: say what is wrong ("it fires on 'not working yet'") and the model
  edits the regexes. **Review the rule…**: it reads the rule's figures and last fires,
  proposes changes, and saves nothing until you agree.
- **Rule** shows the file. **Stats** shows fires by cause, outcomes, judge answers and
  times, and the last ten fires.

**`/rules <name>`** opens one rule. Without a TUI both print text.

**`/new-rule <what must not happen>`** has the model write a rule. Add `project` for a
project rule, or `from-last` to use a sentence from the last answer as its first example.

**The regex check.** When the model saves a rule file with `edit` or `write`, the new
rule is compared with the old one on up to 2 000 recent replies, and as many commands for a
rule that reads them: how many start firing,
how many stop, with a few quotes. You get a card and the model reads the same. It takes
at most five seconds. A file written through bash is not checked.

## Settings and files

`<agent dir>/pi-rulebook.json`, all optional:

| Key | Meaning |
|---|---|
| `judgeModel` | The model that `judge: evidence` asks: `"provider/model-id"`. Default: the session's model |
| `ruleJudgeModels` | One rule's own judge model, by the rule file's full path. `/rules` writes it |

| File in `<agent dir>/pi-rulebook/` | Holds |
|---|---|
| `trusted-rules.json` | the hashes of the project rules you approved |
| `rule-fires.json`, `rule-stats.json` | counts and statistics |
| `imported.json` | that pi-keeper's settings and statistics were copied |

`PI_RULEBOOK_BELL=0` turns off the terminal bell of the review dialog.

A session records what the rules did in `pi-rulebook-*` entries: `fired`, `outcome`,
`judged`, `ran` (commands that can be evidence), `asked` (what you typed), `edited` and `probed`.

```bash
grep -h '"customType":"pi-rulebook-fired"' ~/.pi/agent/sessions/*/*.jsonl | tail -5
```

`npm run rulebook-report`, from a checkout, prints the statistics of the whole session
history, pi-keeper's fires included.

## Writing a good rule

- **Aim at a claim that can do harm, not at the topic.** Tie the quantity to a noun:
  `\b(all|every|full)\b` followed by `tests?|suite|checks?` and a pass word fires on "all
  26 tests pass" and not on "all seven files are listed".
- **Put exceptions in `except`,** not in lookbehinds. For "can't", "won't" and "isn't" write
  `\w+n['’]t`: a bare `n't` between two `\b` never matches.
- **Give it `fires:` and `quiet:` lines.** They are checked at every load, so a later edit
  cannot break the rule unnoticed. A wrong fire is best fixed by adding its sentence as
  `quiet:` first.
- **Write the body as an action,** not as blame: "run `npm test` and quote the line".
- **Prefer a narrow regex and a forgiving body.** A wrong fire costs one request.

## When a rule misbehaves

| It does not fire | Check |
|---|---|
| `/rules` does not list it | Is it a `.md` file directly in one of the four folders? |
| `skipped`, `off` or `needs review` | `/rules` gives the reason. A regex that ran for over a second on one answer is `skipped` until you change the file |
| `fired this session` | A plain rule waits until its correction is out of the context. `refire: true` changes that |
| It has `unless-ran` | A matching command succeeded after the last edit, maybe in an earlier prompt |
| It has `unless-asked` | You asked for it, and have not taken that back |
| It has `when-asked` | The message being worked on does not ask. An `asked:` line with your words shows whether the regex reads it |
| It never fires anywhere | Is an old pi-keeper loaded? A notice at start says so |

| It fires when it should not | Check |
|---|---|
| The tests did run | The command must start with the `unless-ran` match, succeed, decide the line's exit code (`npm test \| tail` and `npm test; echo $?` do not), and come after the last edit |
| A command you approved in pi-keeper's dialog is blocked | The approval is not a request. Ask for it in a message, or use `action: correct`. When pi-rulebook loads before pi-keeper, pi-keeper does not ask about a blocked command |
| A command is blocked although you asked before | It was used: see [Rules that wait for your request](#rules-that-wait-for-your-request) |
| You did ask | Add your message as an `asked:` line: `/rules` then says whether the regex reads it. Say it again if the rule is newer than the request |
| `except` does not help | It sees only the matched sentence. A sentence ends at `.`, `!` or `?` before a space, and at a line break |
| The card says `no verdict` | The judge gave no usable answer, so the rule fired. Stats shows why: `timeout` means a slow model, `error` credentials or the provider |

| It fires and nothing improves | Check |
|---|---|
| Many `no action` outcomes in Stats (the model neither ran the command nor took the claim back) | The body does not say what to do. Use **Review the rule…** |

## Moving from pi-keeper

pi-keeper 0.3.0 deprecates its rulebook and 0.4.0 removes it. Update pi-keeper first, then install, then restart pi or run `/reload`:

```bash
pi update --extensions
pi install npm:pi-rulebook
```

**What stays.** Your rule files are not moved or changed. pi-rulebook reads pi-keeper's
two folders and its own two. Resumed sessions do not repeat a correction that pi-keeper
already sent.

**What is copied, once.** In the first session that pi-rulebook runs: `judgeModel` and
`ruleJudgeModels`, and the counts and statistics. pi-keeper's files are not changed.

**What you are asked again.** Approvals of project rules are not copied: pi-keeper up to
0.2.4 showed only the file names in its review. pi-rulebook shows the whole text, once.

**With both installed,** pi-keeper keeps the permissions (`/permissions`, `/keeper`) and
pi-rulebook runs the rules. pi-keeper before 0.3.0 cannot turn its rulebook off, so
pi-rulebook stays off beside it and asks you to update.

**What is different.** The check of a rule file the model writes comes after the write.
pi-keeper showed it in the approval dialog, which now shows only the diff. New rules are
saved to the pi-rulebook folders.

**Without pi-keeper,** nothing asks before the model writes to
`<agent dir>/pi-rulebook/trusted-rules.json`, where your approvals are.

**Going back.** `pi remove npm:pi-rulebook`, then `/reload`. pi-keeper 0.3 runs its
rulebook again. It cannot read the pi-rulebook folders, so move the rules you made since
then: from `<agent dir>/pi-rulebook/rules/` to `<agent dir>/pi-keeper/rules/`, and from
`.pi/rulebook/` to `.pi/rules/`. Counts from in between stay in pi-rulebook.
pi-keeper 0.4.0 has no rulebook to go back to. pi-keeper ignores `on`, `action` and
`unless-asked`: turn off the rules that use them first, or it matches them against answers.

**Back to pi-rulebook 0.1.0.** It skips a rule with `on: command` or `on: reply` and says why. It ignores
`unless-asked` and `when-asked`, so such a rule fires more often. Nothing else changes.
