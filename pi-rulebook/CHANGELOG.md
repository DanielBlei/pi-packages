# Changelog

## 0.1.1 - unreleased

Rules written for 0.1.0 work unchanged, and so do its sessions, statistics and approvals.

### Added

- `unless-asked`: a rule stays quiet while you have asked for the thing it is about. Only what you typed counts, your latest word wins, and "yes" counts as an answer to the model's offer. `asked:` and `not-asked:` lines are example messages, checked when the rule loads.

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
