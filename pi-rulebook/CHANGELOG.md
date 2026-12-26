# Changelog

## 0.1.1 - 2026-12-26

Rules written for 0.1.0 work unchanged, and so do its sessions, statistics and approvals.

### Added

- `unless-asked`: a rule stays quiet while you have asked for the thing it is about. Only what you typed counts, your latest word wins, a request ends once it was used, and "yes" counts as an answer to the model's offer. `asked:` and `not-asked:` lines are example messages, checked when the rule loads.
- `on: command`: a rule reads the shell commands the model runs, also inside pipes, `$(…)`, `bash -c` and behind `sudo` or `git -C`. `on: reply, command` reads both; `reply` is the new name for `answer`, which keeps working.
- `action: block`: a matching command does not run, and the model reads your rule as the reason. The default, `correct`, corrects after the command ran.
- `when-asked`: the opposite of `unless-asked`, a rule that applies only when your message asked for something, for "I asked for X and it did Y".
- `/rules` sets what a rule reads, its action, and whether your request silences it or is needed.
- The example rule is a real rule with every field, switched off. An example you already have is not replaced.
- The regex check compares a rule with what it reads: recent replies or commands.

### Changed

- In `/rules`, "Change the match…" and "Review…" are now "Rewrite the match…" and "Review the rule…", in a tab of their own, **Ask the model**. Refire shows "once" or "every match", and Judge "off" or "with a model"; the file keeps its values.
- When several rules ask a judge about one reply, they ask at the same time.
- Stats has a new outcome, `taken back`: the model withdrew the claim instead of running the command. It was counted as `no action`.
- A rule with `refire: true` no longer fires on the sentence that takes its claim back.
- pi-rulebook warns when `judge: evidence` is set on a rule that reads only commands, where it has no effect.
- After a rule file is written, the check also says that the rule loads and that its examples pass.

### Fixed

- The review of a project's rules ignores Enter for half a second after it opens and after you type into it, so the Enter of a message you were writing no longer loads them. It says when it ignored one; press Enter again. Arrows and Esc work at once.
- A blocking rule with `unless-ran` no longer lets a command through after an edit made earlier in the same line, or by another call of the same batch.
- A redirect into temp, such as writing a commit message to `/tmp` or to a `mktemp` file, no longer counts as an edit.
- A request is used up also when the command it asked for sits in a line over 4 000 characters.
- A rule file of yours that cannot be read still hides a project rule of the same name.
- Command rules now see `bash -ce`, `bash -cx`, `bash -c --` and a here-string given to a shell (`bash <<< "…"`).
- A very long command can no longer make a command rule time out and be left out.

## 0.1.0 - 2026-12-24

First public release: the rulebook of pi-keeper as a package of its own, with the same features.

### Added

- Rules, `/rules`, `/new-rule`, the evidence judge, statistics and the regex check work as in pi-keeper. pi-keeper is not needed.
- Your pi-keeper rules keep working where they are. Statistics and judge settings are copied once, and pi-keeper's own files are never changed. Approvals of project rules are not copied: the review asks once more, with the whole text. See [Moving from pi-keeper](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/guide.md#moving-from-pi-keeper).
- New rules are saved to `<agent dir>/pi-rulebook/rules/` and `<project>/.pi/rulebook/`.
- Beside pi-keeper 0.3.0 or later, only pi-rulebook runs the rules. Beside an older one it stays off and says so.
- The review of a project's rules shows their whole text before you can load them, invisible characters included.
- A rule cannot freeze pi: a regex that runs for over a second on one answer is stopped and its rule left out until you change it, and a rule file must be a plain file of at most 256 KB.
- Installed twice, for you and for a project, only one copy runs the rules.

### Different from pi-keeper

- The check of a rule file the model writes is shown after the write, not in the approval dialog before it.
- `command -v pytest` is no longer evidence that the tests ran.
- `on: answer` is accepted in a rule file. Any other value skips the file.
