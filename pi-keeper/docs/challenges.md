# Challenges

What is still open, limited or unproven in pi-keeper. Problems that are
solved belong to the [ADRs](adr/README.md) and are not repeated here.

## Open

- **Plan approvals often do not lead to execution:** many go back to planning or are declined, and the plan view and plan prompt have changed since, so whether that shows in outcomes is not yet known.

- **Prompts that remain:** reads outside the project, inline python that is not statically readable (an unknown import, a computed path, `python3 x.py`, a double-quoted `-c`), other heredocs than a plain scratch-dir write, `while`/`if`/`case` and functions, `$( )`, `cd` out of the project, a loop over a glob (once per session), edits to pi's `models.json` and recursive `rtk grep -r` over a tree with a `.env` still ask by design, and each one is a cost.

- **Subagents:** background asks are limited (a reply takes up to about half a second; a parent blocked over 15 seconds looks gone to its children), and artifact writes are not scoped to the child's own directory because the artifact id is not the run id.

- **Approve with a note:** Shift+Tab approves into per-edit approval, never auto, and does not exist without a TUI, so a "yes, but ..." note costs a round trip.

- **Telemetry gaps:** a dialog wait cannot be told apart from the user being away, `promptVersion` misses lane-line, rules-line and `modes.ts` table changes, and idle cost is measured per poll, not per session.

- **`subagent` input is not locked after a gate is approved:** another extension could rewrite it before pi-subagents runs it (see design: "another extension may rewrite tool input after our decision").

- **A custom pi-subagents `singleRunOutputBaseDir` is not read:** a relative single-child `output` written there is not judged, so a report can land in the project unchecked.

- **File lists that reach a reader are not all traced:** `while read` loops, `$(…)` (`cat $(ls)`) and a list file (`xargs cat < list.txt`) are not followed, like `cat $VAR`; ANSI-C escapes such as `$'\x2eenv'` are not decoded.

- **A tilde inside quotes is treated like an unquoted one:** `cat "~root"` asks (fails closed).

- **Heredoc bodies can add an extra ask:** in a command that also redirects.
