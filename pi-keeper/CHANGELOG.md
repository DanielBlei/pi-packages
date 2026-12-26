# Changelog

## 0.3.1 - 2026-12-26

### Fixed

- The permission dialog ignores Enter for half a second after it opens and after you type into it, so the Enter of a message you were writing no longer approves a call. It says when it ignored one; press Enter again. Arrows, page keys, Esc and the mode shortcut work at once.
- The other prompts that open on their own do the same: the plan approval, loading a project's allow rules, the review of its rulebook rules, and the pi-cc-extensions fix. In the plan approval, a note you typed still sends at once.
- The review of a project's allow rules lists every rule and scrolls. It showed only the first 20, though *Load them* loads all of them.
- A project rules file that cannot be read is no longer overwritten when a rule is saved or removed, which lost the rules in it. You are told the change was not saved.
- A command preview from a highlighter that changes the text now falls back to pi's own highlighter.
- `R=$(curl …)`, `echo "$(curl …)"` and other lines that only hold or print downloaded text no longer ask. It still asks when the line could run it. A backtick `curl` given to `eval` or a shell, or run as the command, now asks like the `$(…)` form.
- A token that is only captured (`T=$(gh auth token)`), sent in a `curl` or `wget` header, or piped into a `… login --password-stdin` no longer asks. It still asks when the line also shows, traces or writes it.
- Reading a secret store now asks: `oc extract secret/… --to=-`, `declare -p` of a secret-named variable, `aws secretsmanager get-secret-value`, `aws ssm get-parameter --with-decryption`, `az account get-access-token`, `az keyvault secret show`, `vault kv get`/`read`, `pass show`, `op read`/`item get`, `secret-tool lookup`/`search` and `gpg --export-secret-keys`.
- `find . -delete` and `find . -exec rm …` from a repository root, which would take `.git` with it, now ask. A narrowed find (`-name`, `-type d`, `-maxdepth`, …) still runs.
- A literal argv in python's `os.exec*`, `os.spawn*` and `pty.spawn` is now judged as that command.
- Dangerous git commands are now seen behind git's global options (`git --work-tree . push`, `--git-dir`, `--namespace`, `--config-env`, `--attr-source`).
- `git checkout -f`, `git switch -f` and `--discard-changes`, `git restore ./` and `git branch --delete --force` now ask, like their other spellings.
- `git commit -n`, and a `git -c` or `--config-env` that sets `core.hooksPath` or a program to run, now ask.
- `git restore --staged .` no longer asks: it only unstages.
- A resource or file named like a dangerous verb no longer asks: `kubectl logs apply`, `kubectl auth can-i create pods`, `helm get values install`, `terraform plan -out apply`, `npm view publish`, `aws s3 ls remove-me`.
- `--dry-run` (client or server) with `kubectl`, `oc` or `helm` no longer asks, nor does a dry run of `npm`, `pnpm`, `yarn npm`, `cargo`, `uv` or `gradle publish`, or of `wrangler deploy`. `kubectl set … --list` and `--local` run.
- More cluster changes now ask: `set`, `autoscale`, `expose`, `uncordon`, `certificate approve`/`deny`, `oc new-app`, `tag`, `secrets link`, `adm prune --confirm`, `adm policy` and `policy add-*`/`remove-*`.
- More publishing and deploying now asks: `uv publish`, `mvn deploy`, `gradle publish`, `helm push`, `docker buildx build --push`, `git subtree push`, `git lfs push`, `gh repo create --push`, `vercel --prod`, and `deploy` with `firebase`, `netlify`, `fly`, `wrangler` or `serverless`.
- User-wide installs (`pipx`, `uv tool`, `cargo install`, `go install x@version`, `gem`, `brew`) and global uninstalls now ask. `cargo install --path` and `go install ./...` run.
- `docker volume remove`, `podman volume remove` and `docker-compose down -v` now ask.
- The command run by `docker exec`, `compose exec` or `kubectl exec … --` is now judged too, so `docker exec db dropdb x` asks. Installs, permissions and services inside a container still run.
- `yarn workspace <name> publish`, `vercel deploy --prod=true`, `vercel --target production`, `poetry -C <dir> publish` and `docker compose -f <file> push` now ask.
- A package launcher (`npx`, `bunx`, `npm exec`, `pnpm dlx`/`exec`, `yarn dlx`/`exec`) is judged as the command it launches, so `npx wrangler deploy` asks.
- A command that runs outside the project through a tool's own flag now asks: `npm -C`, `go -C`, `cargo -C`, `uv --directory`, `poetry -C`, `terraform -chdir`, `gradle -p`, `mvn -f`, `bun --cwd`, `git --git-dir`, `--work-tree`, `GIT_DIR` and `GIT_WORK_TREE`. A remembered command no longer covers these.

## 0.3.0 - 2026-12-24

### Added

- **Agentic mode** (red; `/mode agentic`, the mode shortcut, or "Yes, in agentic mode" when you approve a plan): auto without the stops ([ADR 0011](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/adr/0011-agentic-mode.md)). What auto asks about is blocked with a reason, a safer route and an id, and the work goes on. The model can escalate one blocked call with the new `ask_approval` tool; the dialog waits two minutes, and *Yes* runs that exact call once. `sudo` and project `deny` rules can't be escalated. Ordinary outside reads run when only reading commands get the file and no secret file is found under them; an outside script (`bash ~/x.sh`) is blocked. What is too large to check (a loop over 1024 rounds, a python file over 256 KB or not read to its end, a command over 128 KB) is blocked. Subagents follow the same rules, and so do the gate commands of a subagent launch.
- A run that leaves blocked calls ends with a row that lists them. In agentic mode, `/blocked` lets you approve them, except a subagent's and a subagent launch, and has the model finish.
- `/keeper` has an **Agentic** tab: `agentic-ask-timeout` (default `2m`) and `agentic-blocks-in-a-row` (default `3`). The 10th blocked call of a run also brings the model one reminder.

### Deprecated

- The rulebook (`/rules`, `/new-rule`) is now its own package, [pi-rulebook](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/README.md): `pi install npm:pi-rulebook`. With it loaded, pi-keeper turns its own rulebook off. Without it the rulebook runs as before, and you get one notice per session if you have rules. pi-keeper 0.4.0 removes it. Permission rules (`/permissions`) stay.

### Changed

- **Check your key habits.** The mode shortcut cycles `default → auto → agentic → plan`: two presses from `default` used to reach `plan` and now reach `agentic`. In the plan review, row 3 is now *Yes, in agentic mode*; the row that also allows the plan's commands moved from 3 to 4.
- Read-only git in another repository (`git -C ../lib log`, `cd ../lib && git status`) runs in every mode, for subagents too, once you allowed reading that repository ([ADR 0004](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/adr/0004-grants-and-running-elsewhere.md)). In temp it no longer asks. Plan mode's dialog now offers the read grants when one would settle the ask. A repository nested in the project still asks.
- A subagent launch in a directory where the child could do nothing (`/tmp`, another project) is refused at once, and the message says how to correct it ([ADR 0009](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/adr/0009-subagents.md), SUB-9).
- Block texts name the protected path, suggest absolute paths instead of a `cd`, and ask a subagent to report the block's id and command.
- The tool list has one more tool, `ask_approval`, in every mode, so it stays the same when you switch. A session resumed from 0.2.4 sends its prompt prefix anew once.

### Fixed

- Invisible characters in a command, a path or a project rule show as a mark in dialogs and reviews, all of them that Unicode knows (tags, fillers, variation selectors). Some were hidden, and the model still read them.
- A python script named with `~` or `$HOME` (`python3 ~/x/del.py`) is read before it runs, like one named in full. After you allowed reading that folder it ran unread in auto.
- A rulebook rule can no longer freeze pi: a regex that runs for over a second on one answer is stopped and its rule left out until you change it, and a rule file that is a link to a device, or over 256 KB, is skipped. A judge model that does not stop at its time limit no longer holds the turn.
- A rulebook rule that cannot be loaded still takes precedence over another of its name, a prompt that waited while the agent was busy starts a new run for `unless-ran` rules, and `/rules` changes one line only in a file with mixed line endings.
- `git grep --untracked` and `--no-index` could print a `.env` that git does not track without asking, in every mode but agentic. They now ask like `grep -r`; a `.env` that `.gitignore` names and the search skips does not.
- With pi-cc-extensions loaded, the plan was missing from the review when `exit_plan_mode` stood next to another tool call: pi-cc-extensions folded both into one card, whatever `excludeRenderers` says. The plan now has a transcript row of its own there. pi also tells the terminal that it waits for you while the review is open.
- A `>` or a write word inside a text no longer counts as a write to a protected path when every command of the line only reads: `jq 'select(.a > 1)' ~/.pi/agent/sessions/…` runs.
- `find <dir> | xargs grep x` over pi's session files, temp or a folder you allowed is checked for secret files instead of always asking.
- A loop of reads after a `cd` no longer counts as running a command there.
- A rulebook rule that fires without asking for another turn no longer cancels a continuation that another extension asked for.
- A dialog that was open at `/reload` or a session switch no longer blocks later permission prompts, and a dialog of another extension that uses the same lock no longer opens over one.
- The check of a rule file against recent answers runs again when pi-keeper is installed outside pi's own folder. It said that it could not run.
- The review of a project's rulebook rules shows their whole text. It showed only the file names.
- The check of a rule file no longer starts a second pi, with recent answers as its prompt, when pi is a compiled binary. It is skipped there.
- `time ! npm test` is no longer evidence that the tests passed.
- A rule file's name can no longer send terminal codes from an expanded card or the `/rules` completions.

## 0.2.4 - 2026-12-22

### Added

- A planning run that ends without `exit_plan_mode` no longer leaves the plan unseen: pi-keeper shows the plan and opens the same approval dialog ([ADR 0008](docs/adr/0008-frozen-prompt-prefix.md), PLAN-1 to PLAN-4). It waits for the end of the run and for background subagents, needs a complete plan the user has not decided on, and starts on the note field so a stray Enter approves nothing. Otherwise one notice says why. `exit_plan_mode` itself is unchanged.
- `/plan review` opens that dialog by hand.

### Changed

- Fewer prompts for python that only reads ([ADR 0006](docs/adr/0006-unknown-and-inline-code.md), CODE-2): a literal path is followed through a function's locals and a helper's parameters, `str(path)`, `Path(…).open()`, `__file__` and `argparse` options, and two functions may use the same name. A secret, an outside file or a write reached that way is judged as before, and a computed path still asks.
- `$(…)` no longer always asks in default and plan ([ADR 0006](docs/adr/0006-unknown-and-inline-code.md), SUBST-1 to SUBST-4): `echo "on $(git branch --show-current)"`, `n=$(wc -l < f); echo "$n"`, `$((3 + 4))`, `$(pwd)/f` and `cd "$(git rev-parse --show-toplevel)"` run when the commands inside may run. Output that names files, options or code still asks, and the dialog says so.
- `if` blocks no longer always ask in default and plan ([ADR 0006](docs/adr/0006-unknown-and-inline-code.md), BLOCK-1 to BLOCK-4): one runs when each of its conditions and branches may run, and one part that asks or is denied decides for the block. `… | while read -r x` and `while read -r x; do …; done < file` run when the body only prints. A variable or a `cd` left behind by a branch, a loop that hands the names it reads to a command, other `while` loops and `case` still ask, and the dialog says why.
- A python script that cannot be judged gives one reason, which names the risk; the "`python3` isn't on the read-only list" line no longer repeats it. `node <file>` says that the file is not read.
- Plan mode tells the model to write read-only python with literal paths when it needs a script.
- The rulebook engine is now its own module: `extensions/rulebook/session-events.ts` (`registerRulebookEvents`, called between the probe and the permission session events), and no file under `extensions/rulebook/` imports from `extensions/keeper/`; `tests/unit/rulebook-module.test.ts` pins that boundary and the registration order. No behavior change: same fires, same outcomes, same dialogs, in the same order.
- `npm publish` also runs the linter and the format check. How many command forms stopped asking since 0.2.3, and what a replay of real sessions could and could not show, is in [development.md](docs/development.md#baselines).

### Fixed

- In auto, a delete after `cd` into a folder that may not be there now asks. pi-keeper took every `mkdir` in a line as done and every folder on disk as still there, so `false && mkdir <scratch>/n; cd <scratch>/n; rm -rf *` and `rm -rf <scratch>/n; cd <scratch>/n; rm -rf *` ran unasked, in the project. A `mkdir` counts when it surely runs and can work; a chain joined by `&&` stops at the first failure, so it runs as before.

## 0.2.3 - 2026-12-16

The rulebook learns what would make a correction unnecessary ([ADR 0010](docs/adr/0010-rulebook.md)).

### Added

- Rule fields, all optional:
  - `except:` is a regex tested on the matched sentence only.
  - `unless-ran:` names a command that proves the claim. The rule stays quiet when that command succeeded after the last edit, even in an earlier prompt. The command must start the line and decide its exit code, so `npm test | tail` and `npm test || true` do not count.
  - `intent:` is the rule's purpose in plain English.
  - `judge: evidence` asks a model whether a test that passed after the last edit really proves the claim (`pytest tests/test_one.py` against "all tests pass"). It is asked only then, never on a match without evidence. A "no" fires the rule (`"by":"judge"`), and so does no answer at all (a 10 s timeout, an error, no model or an unclear reply; `"by":"no verdict"`). The judge reads the rule's description and intent, the claim, and the last three commands that passed the evidence check since the last edit, each with the end of its output; never the regexes.
  - Every judge call is logged as a `pi-keeper-rule-judged` session entry (rule, model, answer, milliseconds, proofs read), a "yes" included, so a short timeout or a flaky model shows.
  - At start, pi-keeper warns when `judgeModel` is not a model pi knows or has no credentials, and when a rule has `judge: evidence` without `unless-ran`. These are warnings: the rules still load.
  - `refire: true` fires on every match instead of once.
  - `fires:` / `quiet:` are example sentences, checked when the rule loads; a rule that breaks them is skipped.
- `judgeModel` in `pi-keeper.json` (`"provider/model-id"`, any model pi knows) picks the judge's model. A rule's own entry in `ruleJudgeModels` wins over it; without either, the judge uses the session's model.
- The correction and the card quote the sentence that matched.
- Each fire gets an outcome when the run settles (`pi-keeper-rule-outcome`): `acted`, `no action`, `replied`, `no chance` or `aborted`. `/rules` shows `12 fires · 9 acted` for `unless-ran` rules.
- `pi-keeper-ran` session entries record each bash, PowerShell, edit, write and subagent call (the command up to 4 000 characters, success, whether it edited), so the evidence survives a resume. A longer command is never evidence: what was cut off could hide its exit code. A subagent call counts as an edit, since the child may have changed files.
- `/new-rule` writes `intent`, `except` and examples, and `from-last` takes the offending sentence from the previous answer.
- `/rules` changes rules ([ADR 0010](docs/adr/0010-rulebook.md), RB-16 to RB-21):
  - Enter opens a rule as a settings panel, like `/keeper`. Settings: Enabled, Judge, Judge model, Refire, Description, Intent. Rule: the rule as written. Esc goes back to the list.
  - Each change rewrites one line of the rule file. Nothing is written when the file changed since `/rules` read it, is a symlink or outside its rules folder, or would not load. The file keeps its mode.
  - Judge model lists the models pi has credentials for, with a filter. The choice goes to `ruleJudgeModels` in `pi-keeper.json`, keyed by the rule file's path, never to the rule file. An own model pi does not know fires as no verdict, with a warning; it never falls back to another provider.
  - **Change the match…** sends the model your words (fenced) to edit and test the regex. **+ New rule…** sends `/new-rule`. Both wait for the current run.
  - A project rule changed in `/rules` stays approved; one the model changes is reviewed again.
  - Each change leaves a `pi-keeper-rule-edited` session entry.
- `/keeper` → **Mode shortcut** (`modeShortcuts` in `pi-keeper.json`) sets the keys that cycle the mode, such as `alt+k` or `f6`, in place of Ctrl+Shift+M and Alt+M. A key needs ctrl, alt or super, except F1 to F12. It applies after `/reload`; the plan review answers the same keys.
- What rules did ([ADR 0010](docs/adr/0010-rulebook.md), RB-22 to RB-24): `rule-stats.json` keeps fires by cause and model, outcomes, judge answers with their times, and each rule's last ten fires. The rule panel has a **Stats** tab, and `npm run rulebook-report` prints the same for the whole session history: events ordered by their own time, an entry copied into a fork counted once, and an outcome matched to its fire. Fire records carry the session's model, and the outcome entry carries its fire's id; the judged entry carries the rule's kind, and a command longer than the 4 000-character cap never makes an outcome `acted`. A rule named `__proto__.md` keeps statistics like any other. Two pi processes sharing an agent directory can lose a statistics update; the counts are advisory (ADR 0010, Limits).
- A rule file the model edits or writes is checked against recent answers (RB-25, RB-26): what starts and stops firing, shown in the edit's approval dialog before it is written, in the edit's result for the model, and on a card. The comparison runs in a child process with a 5-second deadline, loaded through jiti so it works from an npm install too, so a proposed regex that backtracks catastrophically cannot block the dialog: the check says it was skipped (a timeout is killed; a child that cannot run says that instead). The predicted new text uses the edit tool's own matching: every `oldText` is located in the original text exactly once, with smart quotes normalized. No tool is added, so it costs nothing until a rule file changes.
- `/rules` text tabs (the rule as written, its statistics) no longer lose a line that contains "to cancel": the settings list's own hint is dropped only from the settings list.
- **Review…** in the rule panel (RB-27) asks the model to propose changes from the rule's statistics and last fires, and to wait for your answer.
- `/new-rule` and Change the match no longer ask the model to test regexes with `node -e`: the check on save does it.
- The rulebook may move to its own package: new rulebook code lives in `extensions/rulebook/`, and ADR 0010 lists what ties it to pi-keeper.
- `enabled: false` turns a rule off: listed as `off` in `/rules`, never fires, still hides a project rule of the same name.

### Changed

- A rule fires again once a compaction dropped its correction from the model's context. Before, it stayed fired for the whole session after the correction was gone.
- A rule file's parse is cached by content, so its examples are checked once per change, not every turn.
- `rulebook-check` reads each rule's own `fires:`/`quiet:` lines. `rulebook-fires` uses the runtime's matcher, `except` included.

### Compatibility

- A rule file from before 0.2.3 needs no change and fires exactly as before: `condition` still runs on the whole tail of the answer, and a rule with none of the new fields keeps firing once while its correction is in context.
- Fire records from before 0.2.3 have no `sentence` or `by`; `/rules` and the card show them as before.
- `/rules <name>` in a TUI now opens the rule's panel; without a TUI it prints the rule as before.
- A rule file without `enabled:` is on; `pi-keeper.json` without `ruleJudgeModels` uses `judgeModel` as before.
- `rule-fires.json` from before 0.2.3 has no `acted` counts; it reads as zero acted, and the next fire keeps the file's counts.
- Judge values from the 0.2.3 pre-release still load rather than being skipped: `judge: act` and `judge: both` read as `evidence`, `judge: fire` as `off` (the judge that confirmed every fire was removed). A `judge` without `intent` loads too: the judge reads `description`.

## 0.2.2 - 2026-12-09

### Added

- The mode message — and a child's rules message — names the session's git branch and today's date:
  `Git: branch <branch> (default: <default branch>)` and `Today: <local date> (<local timezone name>)`, e.g.
  `Git: branch feat-x (default: main)` and `Today: 2026-12-08 (Europe/Paris)`, read from `.git` files and the
  clock (no `git` or `date` process; a worktree follows its `gitdir` file and `commondir`, and the walk never
  crosses the home directory). Every git file is read capped and only when it is a regular file (a FIFO or a
  link to a device is never read), and a name git could not have written — a crafted `HEAD`, or a reftable
  repo's `.invalid` placeholder — means no git line rather than a wrong one. Both lines join the delivery fingerprint, so the message re-sends only when one
  of them changes; a session from before this change re-sends once. A locked child gets neither line, and
  `modeInstructions: "prompt"` sessions keep their frozen prefix and get none. What the lines save and what
  they cost is measured by `scripts/measure_context.py` (baselines in `docs/development.md`; see Development below).

### Fixed

- `pi -c` no longer re-sends the whole mode message every turn. Before, each process made a new scratch
  dir, and the dir's path is part of the message's fingerprint, so a continuation re-sent everything although
  nothing the model needed had changed. The dir is now recorded in the session (`pi-keeper-scratch`, with
  the session id) and a process that continues the session reuses it — after the same on-disk checks that
  verify a child's scratch claim (a real dir of this user, directly under a keeper temp base, no symlink,
  not group- or world-writable) — so the message is sent once per session again. The dir is also re-checked
  on every use, the permission check's own included: one that vanished or stopped passing the checks stops
  counting as scratch at the next call and is never trusted again at the same path, so writes to it are
  judged like any path outside scratch (a path another user sits at asks), and the next prompt names a fresh
  dir with one re-send. A fork gets a fresh dir because
  it is a new session: the record on its copied branch names the old session's id, which no longer matches
  (two processes continuing the same session share the recorded dir without conflict). Subagent children
  keep their own per-child dirs and never restore a record; a child's dir is named in its system prompt, so
  it is never replaced (that would change the prompt): a vanished one is made again at the same path, and one
  that fails the checks keeps its name but loses its scratch privileges. `modeInstructions: "prompt"` sessions also
  stop changing their frozen prefix per process. The baseline that motivated this — mode deliveries per
  prompt, continued against single-process parents — is in `docs/development.md`.
- A background child's relayed ask no longer names blockers that were not real. Before, in a compound
  command that `cd`s into the child's scratch dir, the dialog counted the `cd` as leaving the working
  directory and a write there as outside it, although the child itself would have run both unasked. The child now names its scratch dir in the ask, and
  the parent uses it — after checking the claim on disk (an existing `pi-keeper-*` temp dir of this user, no
  symlink, not group- or world-writable, not the parent's own) — to explain the ask: only the segments that really
  need the user are named. Verdicts are unchanged: what the parent allowed, denied or asked before, it still does —
  the options the dialog offers and the re-check after a grant picked in it included — so no claim can widen
  what runs unasked. A child sends the field only when the parent's heartbeat names it, so a
  parent upgraded mid-session never drops requests it cannot read.

### Changed

- The scratch-dir line in the prompts says to name files by absolute path instead of `cd`-ing into the dir.
- A startup sweep now removes this user's scratch dirs — the `pi-keeper-XXXXXX` dirs pi-keeper makes, mode
  0700; never the analyzer's `pi-keeper-pyan-*`, a shared `pi-keeper-*` dir an agent made or one that holds a
  mount point — that no prompt named for 14 days (a prompt naming the dir refreshes its mtime, so a long-lived session
  survives). Scratch dirs are still never deleted on exit, but everything left in a swept dir is gone after
  its 14 idle days, a background subagent's staged deliverables included: copy deliverables out of a
  `/tmp/pi-keeper-*` dir before it idles that long. The sweep runs once per process, after startup.
- The prompts state a fact instead of an instruction for the working directory: every bash call starts fresh there
  and a `cd` does not carry over — in the contract, in the default child prompt (replacing the "already the project"
  wording) and in the `bash` line of the system prompt's `<tools>` section. The models opened about half of their
  bash calls with `cd` into the session cwd and the earlier instruction did not move that number.
- One-time cost of this release: the contract and the `bash` tool line both changed, so the first request after
  upgrading misses the prompt cache, and every open session re-sends its mode message once.

### Development

- Three read-only measurement scripts re-read past sessions from a checkout
  (`python3 pi-keeper/scripts/<script>.py --since <date>`, baselines in
  [docs/development.md](docs/development.md)): `measure_cd.py` — bash calls opening with `cd` into the session
  cwd; `measure_context.py` — branch/date probes and mode-message deliveries, parents vs children;
  `measure_loops.py` — runs of consecutive identical tool calls, whose loop-detection gate read 0.00 per
  100 sessions, so no detector was built. They are what back the claims above.

## 0.2.1 - 2026-12-03

### Added

- Python script files (`python3 x.py`, `python`, `python3.N`) are read and judged as inline code (CODE-2). In auto a danger they name asks.
- Literal arguments of analyzed python are known to it (`sys.argv`), also in a loop.

### Fixed

- False asks: escapes in double quotes (`"a\|b"`, `"\("`, an escaped backtick) next to a variable or loop; a glob
  with a directory under `rtk grep`, which also ignored read grants; analyzed python in a temp or read-granted dir;
  `cd <readable dir> && ls; cat x` (a `;` or newline after the `cd`).
- `python3.12 *` and other versioned interpreters could be remembered as a command; they no longer can.
- A `$(` split by a continued line (`"$\⏎(cmd)"`) was read as text and could run unasked.
- `python3 … | xargs cmd` ran unasked although the script names what `cmd` reads; so did `sort`, `wc`, `du` and
  `find` with `--files0-from`, and `git cat-file --batch`.
- What a script visibly does (a danger, `sudo`, a secret, a project deny) counts in default and plan too, also when the
  command is remembered, and literal arguments count (`python3 -c '…open(sys.argv[1],"w")' .git/config`).
- False asks: a token that a python script only sends in a request header or tests.

### Changed

- `git rebase` and `git update-ref -d` ask, are denied in plan and are never remembered. Finishing or leaving a rebase is
  not affected.
- `docker run`/`exec`, `kubectl exec`, `pypy`, `nodejs` and `python3.Nt` are never remembered as a prefix.
- The first outside read offers the project grant first, then the session and all-reads grants, in every mode.
  *Offer "always allow in this project" for outside read directories* is now on by default.

### Internal

- The large files are split into small modules (`bash/`, `modes/`, `program/`, `rules/`, `project-rules/`, `keeper/`).
  The split itself changes no decision, prompt, setting or file.
- Biome lints and formats the package.

## 0.2.0 - 2026-11-29

### Fixed

- A false "May expose secrets" warning: brackets in quoted code (`d.get("layouts",[])`) were read as an invalid
  glob, which failed closed. Brackets are now read as the shell reads them, and the code of `python3 -c` /
  `node -e` and the text of `echo` / `printf` are no longer expanded against the files on disk. Printing a line
  such as `echo 'shopt -s dotglob'` no longer warns either.
- False asks on plain reads: `cd <readable dir> && <reads>`; a heredoc or here-string of plain text for `wc`,
  `cat`, `head`, `tail`, `grep`, `cut`, `tr`, `sort` or `uniq`; `od`, and `xxd` without `-r` or an output file.
- False asks on inline python: after `cd <dir in the project> &&`; `if __name__ == "__main__":`; comprehensions
  over directory listings; a piped `python3 -c` that reads stdin; read-only use of `yaml`, `sqlite3` and
  `zipfile`.
- False asks after the directory fixes: the target of `< file` is a read, not a write; a redirect is judged where
  the shell opens it (a redirect before a `cd`, or after `env -C`); and python after a variable command word now
  says why it is refused.

### Changed

- Paths are judged where they land: after `cd`, `pushd` and `-C`, in subshells and in `sh -c`.
- No remembered or project command rule covers a command run in an unknown or outside directory (the shared
  `/tmp` counts as outside; the scratch dir is covered), so `make -C "$X"` asks in default and plan. An approval of one exact command
  text is not affected.
- Auto: after `cd $(some command)` the directory is unknown, so writes and commands such as `make` now run
  where they asked before (nothing dangerous is identified). Visible deletes, secret names and protected paths still ask.
- The rules are now written down as ADRs (`docs/adr/`): one table for the session and one for subagents, each
  row tested in every mode.
- Subagents of an auto session now run in auto by default (while their asks can reach you); turn *Subagents
  follow auto mode* off in `/keeper` for the previous behaviour. A mistyped value or an unreadable config
  file counts as off.
- The git repository your session started in counts as the project, for reading, writing and running.
- Auto asks before running anything but a read in another directory. *Yes, allow working in `<dir>/` this
  session* (also offered on outside writes and deletes) makes that directory like the project: read, write, run
  and delete. A grant to read outside no longer covers running or writing there.
- Auto asks only for an identified danger: `eval "$x"`, `$cmd`, `exec()` and unread inline code run. A delete
  with an unknown target still asks.
- Secret asks offer a session "yes": for that exact command, or for that tool on that file (a `write` yes
  covers later writes with any content).
- Temp (`$TMPDIR` and `/tmp`): auto creates entries, and changes and deletes what the session created. What was
  already there, `jiti`, `node-compile-cache`, `pi-*` and `claude-*` still ask.
- Inline `node`, `perl`, `ruby` and `deno` code is judged like python and the shell, by what it visibly does.
- Read-only: `crontab -l`, `npm config get`, `docker volume ls`, `kubectl config current-context`,
  `oc rollout status`.
- Fewer false asks: single capital variables (`P=/dir`) and quoted brackets expand; `rm "$n"` loops and
  `grep -r x $p` are judged on what they expand to.
- *Yes, allow reads outside the working directory for this session* is in the main list, not behind *More…*.

### Security

- Inline `node`, `perl`, `ruby` and `deno` effects are seen after `$(…)`, a backtick or a heredoc, and with a `]`
  inside an array element; literal `.format()` and `%` arguments of `os.system` are filled in; opening a zip or
  tar archive to write counts as a write.
- `git config -f`, `mkfifo`, `mknod`, `mktemp`, `chgrp`, `csplit -f` and an `scp` download are judged for
  outside and protected targets, and `rm --recursive` inside `docker`/`kubectl exec` asks like `rm -rf`.
- A blocked or aborted call no longer leaves a temp name counted as the session's own, and identical entries in
  `/permissions` are removed one at a time.
- A delete or move in inline python after a `cd` that cannot be followed (`cd "$X"`, `env -C "$X"`) now asks
  in auto, as the shell command does.
- Inline `node`, `perl` and `ruby` effects are judged in the directory of `env -C`.
- A `cd` that may not run no longer hides a read outside the project.
- After an unknown location, `touch`, `tee`, `ln` and the other recognised writers ask for protected paths such
  as `.git/config`.
- Secrets are found after a `cd` or `-C` (`cd ~ && cat .netrc`), and by a secret-looking name when the
  directory is unknown.
- A `..` in a path no longer hides a protected file.
- The output file of `xxd`, `less -o` and `iconv -o` is judged as a write, and so is extracting a zip or tar
  archive in inline python.
- A credential variable in a here-string or an unquoted heredoc asks, as with `echo`
  (`docker login --password-stdin <<< "$TOKEN"` now asks).
- Auto no longer misses: `kubectl rollout restart … rollout history`; `node --eval=…`; inline code that moves with
  `cwd=` or `chdir`; the same inline script run in a second directory; a heredoc line like `EOF ` taken as the end;
  `Path("src", "/etc/…")`; scripts with more than 64 effects; `echo` words that `xargs` splits; a `cd` into a
  directory that can't be entered; a project interpreter under a `..name` directory; `git -c … init <elsewhere>`
  under a remembered `git` rule; and `scp -r` through links, skipped folders or trees too large to check.
- A read of a name the tool respells (`report PM.txt`) is judged as the file it really opens.
- A temp entry stays the session's only while it is the file the session created.
- Removing a grant in `/permissions` removes it for subagents too, and a secret answer given in one mode does not
  lift another mode's own checks.
- Auto asks for `oc get oauthaccesstokens`, `-o jsonpath-file=` and `pip install --user` (also as `python -m
  pip` or `uv pip`), which ran unasked.
- Auto asks for a `git clone`, `init` or `worktree add` that creates outside the project when a flag's value
  came before or after the directory, for `find -H`/`-D` deletes outside it, and for a write through a new
  temp link named by a variable.
- Inline commands built at run time (`f"rm -rf {d}"`, `"rm -rf " + d`, `["-rf", d]`) or holding several
  lines are judged like the shell's.
- `write @/path`, `read @.env` and `file://` paths skipped every file check; they are now read as pi reads them.
- Auto judges what a variable, loop or redirect expands to (`x=push; git $x`, `d=.git; echo > $d/hooks/x`).
  A project deny holds over such commands in every mode.
- Auto judges what inline python visibly does: writes and deletes, `os.system` and `subprocess`, secret,
  outside and environment reads, `exec` of built text. It ran unchecked when the script could not be analyzed.
- A `cd` that can fail keeps the earlier directory possible (`cd ~; cd nope || rm -rf a`).
- Asks now: `rimraf`/`del-cli` outside, `crontab -`, `pi install/remove`, `npm`/`pip config set`,
  `docker`/`kubectl exec ... rm -rf`, `scp -r` of a tree holding a secret, and secret reads, deletes or
  outside writes in `node`/`deno`/`perl`/`ruby` one-liners.
- Asks now: outside writes inside `bash -c`, `eval`, `if`, `{ }` and functions; `mkdir`/`touch`/`cp`/`tar`/
  `unzip` into `.git/` or `.pi/`; `... | xargs rm` fed from outside the project; more writers (`shuf -o`,
  `split`, `sponge`, `gzip`, `patch`, `perl -i`, `git init/worktree add/archive -o`, ...), also past a
  remembered rule; `eval` of built text.
- Asks now: credential printers (`gh auth token`, `oc whoami -t`, `kubectl get secret -o yaml`, cloud CLI
  token commands, `git credential fill`, `ps eww`, `node -e` reading the environment) and destructive commands
  (`docker system prune`, `gsutil rm`, `rclone sync`, `trash`, `shred`, destructive SQL, `curl -X DELETE`, ...).
- Writes could leave the scratch dir without asking, in plan mode too: through `..` after a symlink
  (`echo > scratch/link/../f`), through a dangling link, and through a link made by the same command
  (`cp -a`, `cp -r`, `mv`, `ln`, `git clone`, `tar -x`, `unzip`, `rsync`, `cpio` or `7z x` into scratch, then
  a write under it), and through a hard link. All of these ask now. Known gap: in auto, a link made inside a
  subshell, a `$(…)` substitution, a function or a `case` block is not seen yet.
- `cp` and `mv` into an existing directory are judged on each file's landing path (`<dir>/<name>`): a symlink
  planted there was written through, in the scratch dir in every mode and in the project in auto.
- A quoted or escaped member of a bracket glob (`.en[v\]]`) no longer hides a match for `.env`.
- Auto mode no longer misses secret reads that only the expanded command shows: `python3 -c` or a python heredoc
  reading `.env` or a private key, and `x=.env; cat $x`, ran unasked. The secret checks now read the expanded text
  in every mode.
- `shopt -s dotglob` / `nocaseglob` and `GLOBIGNORE=` make `cat *` able to read a secret; such a command asks.
- More credential files are secrets: `~/.npmrc`, `~/.pypirc`, `~/.cargo/credentials(.toml)`, container, Terraform,
  Maven, RubyGems, Composer, S3, MySQL and Vault credentials, the login files of Claude Code, Codex, OpenCode and
  Gemini CLI, rclone, Hugging Face, hub and `~/.terraformrc`, and any `*.ppk` or `*.kdbx`.
- `.[[=e=]]nv`, `.[[.e.]]nv`, `.[[:alpha:]]nv` and `.e[!]]v` are recognised as able to match `.env`; they ran
  as read-only before.
- In default and plan, a scratch-dir write run through `xargs` asks, since `xargs` adds targets the check never
  sees. Auto still judges only the typed targets.
- Writes after a link the command makes are caught in more forms (`cp -T`, after `--`, a redirect on `cd`), and
  the dialog says that this is why it asks. `mv` into another session's scratch dir asks.
- A `grep`/`rg` exclusion that can't be read exactly (`[[:alpha:]]`) no longer hides a secret file from the
  recursive-search check.
- Inline python: `.replace()` with starred arguments is refused. `Path("a").replace(*["b"], *[])` was judged to
  have no effect, so it ran unasked in default and plan mode and renamed the file.

### Added

- Default and auto mode write and create directories under any `/tmp/pi-keeper-*` dir without asking, for the
  main agent and subagents (a child writing into its parent's scratch dir asked before). The dir must be yours,
  not group or world writable, with no symlink or hard link on the way. Only creating commands count (`mkdir`,
  `touch`, `tee`, `cp`, redirects, `git clone`, python writes); `rm`, `mv`, `ln`, `rsync` and destructive git
  still ask, and so does `cd` into a dir that is not the session's own followed by more than reads. Secret files,
  project deny rules and protected names (`.git`, `.pi`, shell rc files) still apply, and a session whose
  project is under such a dir shares none. Plan mode keeps to the session's own scratch dir.
  Because of this, inline python is no longer analyzed when its interpreter or run directory is inside such a
  dir, in any mode.
- A double-quoted `python3 -c "..."` script is analyzed like a single-quoted one when bash passes it on
  unchanged: no `$`, no backtick, and no backslash before `\`, `"`, `$`, a backtick or a newline (`\n` and `\t`
  are fine).
- Inline python may list names recursively: `Path.rglob`, `.glob("**/…")` and `os.walk` on a literal directory
  are judged like `find` on it. `os.walk` is analyzed only as `for root, dirs, files in os.walk(…)`, where
  `dirs` may be read, sorted or filtered but not added to or passed on. Opening, reading, sizing, writing or deleting what they yield still asks, and so
  does a pattern with a directory part, `glob.glob(recursive=True)`, `Path.walk` or following symlinks.
- Inline python may import `ast` (parse and walk a file it reads) and `tomllib`.
- A comment or blank line no longer makes a command unparseable: `# note` followed by `ls` asked before.

## 0.1.3 - 2026-11-21

### Security

- Inline python with a coding declaration (`# coding: utf-7`) or a BOM is refused.
  Python decodes a script file by the declaration while the shell and `python3 -c`
  do not, so such a script could hide `os.system` from the analyzer.
- `oc`/`kubectl` with an output template file (`-o go-template-file=…`,
  `jsonpath-file`, `custom-columns-file`) asks, since it reads a local path the path
  checks never see. `get` of OpenShift OAuth clients or access tokens asks like Secrets.
- A leading namespace option (`oc -n ns get pods`) no longer hides the subcommand
  from the read-only check.

### Added

- Tool and MCP grants: a tool that is not built in, or a call through the `mcp`
  gateway, can be allowed for the session or the project with `Tool(<name>)`,
  `Mcp(<server>/<tool>)`, `Mcp(<tool>)` or `Mcp(<server>/catalog)`. Project rules
  support allow, ask and deny; ask and deny match broadly, so reshaping a call does
  not dodge them. `mcpScript`, gateway `connect`/`action`, directly registered tools
  marked destructive and bash/edit/write are never offered.
- Loops over globs ask once per session (`for f in *.md; do …; done`), with a new
  option "Yes, and allow loops over globs this session".
- Inline python `while` loops ask once per session, with a new option "allow python
  `while` loops this session (higher risk: a loop may not end or may fill memory)".
- Inline python also runs as `cat <<'EOF' | python3` (or `python3 -`), with `python`,
  `python3.N` or an absolute interpreter path (Python 3 only; not in the project,
  scratch dir, a `shims` directory or a relative `PATH` entry), the flags
  `-u -B -I -E -s -S -q`, `<< 'EOF'` and `<<"EOF"`, and a tail of `2>&1`,
  `2>/dev/null`, `| head` and `&&`/`||`/`;` with plain words.
- Session grants for the two options above and for tools are shared with subagents.
- Dev: `npm run replay` replays a recorded session and compares the decisions of two
  code trees.

### Changed

- More safe commands run without a dialog when every part is read-only or covered:
  literal `for` loops, literal lowercase variables, pipes and redirects after `done`,
  `cmd < file`, checksum tools (not `-c`/`--check`), plain heredocs into the scratch
  dir, and statically readable inline python (`python3 -c '…'`, `python3 - <<'EOF'`),
  including `for` loops over a literal list or over `glob.glob`/`iglob`,
  `os.listdir`, `Path.glob` and `Path.iterdir`.
- The secret, outside-read and dangerous-command checks judge the expanded command,
  and dialogs name the real reason.
- A `for` loop that still asks offers its body's command as the session or project
  rule (`harbor` in `for p in a b; do harbor repo list --project "$p"; done`).
- `oc` is judged like `kubectl`: `get`, `describe`, `logs`, `top`, `explain`,
  `version`, `api-resources`, `whoami`, `status`, `projects`, `api-versions` and
  `project` without a name run without a dialog. Secrets, other clusters and the
  rest ask.
- `/rules` shows each rule's lifetime fire count (`12 fires · fired this session`):
  your own rules across all projects, a project's rules in that project. Stored in
  `~/.pi/agent/pi-keeper/rule-fires.json`.
- No answer of an earlier version becomes stricter. Auto mode is unchanged.

## 0.1.2 - 2026-11-18

### Added

- A preview image for the pi package gallery (`pi.image` in `package.json`). The image
  is loaded from GitHub and is not part of the npm package.

### Changed

- Mode icons are now `»` for auto and `≡` for plan. The old `⏵⏵` and `⏸` did not show
  in some fonts and broke the column alignment in some terminals.

## 0.1.1 - 2026-11-18

A review of the whole package. Most entries close a way for a call to run without the
question it should get.

### Security

- A single `subagent` call is judged by its `gate`, `acceptance` verify commands and
  `output` file, as workflow children already were. A `schedule.create` of a workflow
  asks.
- Shell keywords (`for`, `do`, `if`, ...) are never remembered as a command prefix,
  which let any loop body run without a question. A loop gets the exact-command options.
- A backslash at the end of a line joins the lines as bash does (`su\⏎do id`).
- Project `deny` and `ask` rules match the command by path or behind a launcher: with
  `Bash(make deploy *)`, `/usr/bin/make deploy` and `exec make deploy` are denied too.
  `Bash(rm:*)` is read as `Bash(rm *)`.
- More secret reads ask in every mode: `grep -f.env`, `git show HEAD:.env`,
  `ls | xargs cat`, a glob under `~` that matches a secret, and environment dumps
  (`env`, `printenv`, `/proc/*/environ`). Exclude filters (`--exclude=.env`) do not ask.
- `~user/...`, `~-` and a glob outside the project (`cat /etc/pass*`) count as outside.
- Auto mode asks before a redirection writes outside the project (`echo x > ~/notes.txt`).
  Writes to the system temp dir ask.
- `sudo` and dangerous commands are seen through more launchers and shells (`exec`,
  `find -exec`, `pwsh`, `nsenter`). `runuser` is a privilege command. `sudo` after
  `ssh host` asks instead of being denied.
- Download-and-run is caught behind a wrapper or a path (`curl x | env -i bash`).
- More commands are never remembered as a prefix (`tsx`, `uvx`, `dotnet`, `psql`, ...).
  `git rebase --exec`, `git submodule foreach` and `git bisect run` are never covered
  by a rule.
- Smaller: an awk `/` after `x++` hid a pipe to a shell; a restored plan file path must
  be inside the plans directory; with a git repository as home, a subagent's working
  directory is checked against the parent's; `/rules` prints no terminal escape
  sequences; dialogs show zero-width characters as `�`.

### Fixed

- `cd` into another repository combined with git asked again and again. The dialog now
  offers *Yes, and allow git in `<repo>/` this session*.
- The session log redacts more secrets (non-bash tool input, `-u user:pass`, URL
  passwords, token headers).
- A background ask larger than the mailbox limit made the child wait for the timeout.
  It is now denied at once. Turning background asks off in `/keeper` denies pending
  asks with "background asks were turned off in the parent session".
- A background ask that an open dialog already covers opens no second dialog.
- A malformed `trusted-rules.json` is no longer overwritten; pi-keeper warns instead.
- `/mode constructor` blocked every tool call.
- *Ignore for this session* on project rules no longer outlives `/new` and `/resume`.
- A glob with many `*` could freeze pi.
- `/rules` crashed with "Rendered line N exceeds terminal width" on long text.
- A command after `!` is matched by your rules like the same command alone.

### Changed

- `project-exact-commands` is **on by default**: the dialog for a command no prefix can
  cover offers *Yes, and always allow this exact command in this project*. Not offered
  for removals, privilege commands, program-running flags or writes outside the project.
- `/keeper` has two tabs: **Settings** and **Subagents**.
- The mode line after a switch is **off by default**; turn it on in `/keeper` (Dialog)
  or with `modeFlashSecs`.
- A rulebook file with no frontmatter, or a condition that matches ordinary text, is
  skipped with a warning.

### Added

- `BashExact(<command>)` entries in `.pi/settings.local.json` (`allow` only): this exact
  command text runs without a question in default mode. The project option saves one
  when the command cannot be written as `Bash(...)`, such as a `for` loop.
  `/permissions` lists them as "(exact text)".
- *Yes, and allow git in `<repo>/` this session*: after `cd` into another repository,
  git there runs without the question (dangerous git commands still ask). Session only,
  shared with subagents, removable in `/permissions`.
- `/keeper mode-working-row` (`modeWorkingRow`, default off): the mode in the working
  row (`⏵⏵ auto · Working`).
- `/keeper mode-status` (`modeStatus`, default on): off hides the mode in the footer.
- `example-rule.md`, a dummy rule that never fires, is created in
  `~/.pi/agent/pi-keeper/rules/` when it holds no rule file.
- `/new-rule <what must not happen>`: the model writes a rule file and tests its regex.

## 0.1.0 - 2026-11-17

First public release.

- Three modes — `default`, `auto`, `plan` — cycled with Alt+M / Ctrl+Shift+M,
  `/mode` or `/plan`; the mode is restored per branch on resume.
- Per-project rules: `allow` / `ask` / `deny` entries that persist in
  `.pi/settings.local.json`, plus session grants and one-run grants. A rules
  file that cannot be read or parsed makes every shell command ask.
- Checks fail closed: a tool call whose check throws is blocked, not run.
  Malformed `pi-keeper.json` is never overwritten when a setting is saved.
- Command and path checks: `echo` and `printf` of a credential-named variable
  ask; global options before the subcommand of `docker`, `podman`, `cargo`,
  `gem`, `poetry`, `twine` and `gh` do not hide a dangerous subcommand;
  `mcp` and `subagent` are never read-only by annotation; symlinks are judged
  by their target; `$PWD` at the start of a path expands like `$HOME`; reads
  under the system temp dir never ask, writes there still do.
- A glob operand is judged by what it matches on disk. `cat conf/*` asks when
  `conf/` holds an `id_rsa`; a glob, or a plain name, that is a link leading
  out of the project (`src/link.py` pointing at a file elsewhere) asks as an
  outside read; a glob that matches more than 2000 files asks.
- `rtk grep`, `rtk rg`, `rtk find` and `rtk tree` run an unquoted glob that
  cannot become a flag without asking: `src/*.py`, `./*.py` and
  `--include=*.py` keep their literal prefix in every expansion. `*.py`,
  `--pre=*.sh`, `$VAR`, `{-a,b}` and any glob that leaves the project (`../*`,
  `/etc/pass*`, `~/*`) ask: a file named `--pre=x.sh` would reach `rg` as an
  option.
- The rulebook: regex rules that fire only when the model slips, with an
  evidence column and a warning injected into the prompt.
- Plan mode: the plan is written to a plan file, reviewed in the transcript and
  approved before anything else is written.
- Command colors default to `shell-highlight` when pi-shell-highlight is
  installed and to `dim` when not (resolved when each dialog opens); an explicit
  `shell-highlight` without that package means `dim`.
- pi-cc-extensions' plan approval: a one-time dialog at session start offers to
  add `exit_plan_mode` to `excludeRenderers` (apply it, put a prompt for the agent
  in the editor, not now, or don't ask again).
- Subagents: children inherit the parent's mode through a bridge into
  pi-subagents; background children can ask the parent's user. A queued ask
  already covered by an approval in another subagent opens no dialog. A
  background child in auto whose parent's grants cannot be read is locked.
- Workflow, `parallel`, `tasks` and `chain` children (pi-subagents 0.85 and
  newer) work in every mode, plan included: the `subagent_launch` call that
  pi-subagents makes for each child, which the model never sees, is allowed
  under the same condition as `subagent` (the bridge must be registered) and is
  never read-only or listable.
- A launch is judged by what the child leaves behind too: its `gate` and
  `acceptance.verify` commands as bash calls and the file its `output` writes as
  a write, with the mode's own rules; the strictest answer wins, and the dialog
  or the deny names the step. A command that sets `env`, a command whose `cwd`
  is outside the project, and a `commands` or `output` value of a shape the
  check cannot read ask in every mode, even for a command the rules call
  read-only. An `output` path whose artifact directory is a link leading out of
  the sessions directory is not taken for the child's report.
- Background asks pop up as soon as no other dialog is open (*When background
  asks pop up*: `always` by default; `idle` waits for an idle session, `badge`
  only opens through `/approvals`).
- Permission telemetry in the session log, with secrets redacted from bash
  commands, plus the `scripts/extract_flow.py` and
  `scripts/aggregate_failures.py` readers, which live in the repository rather
  than the npm package.
