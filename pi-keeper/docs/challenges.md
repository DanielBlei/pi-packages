# Challenges

What is still open, limited or unproven in pi-keeper. Problems that are
solved belong to the [ADRs](adr/README.md) and are not repeated here.

## Open

- **Plan approvals often do not lead to execution:** many go back to planning or are declined, and the plan view and plan prompt have changed since, so whether that shows in outcomes is not yet known.

- **Prompts that remain:** reads outside the project, inline python that is not statically readable (an unknown import, a computed path, a script file that isn't provably read-only, a double-quoted `-c` the shell would rewrite), other heredocs than a plain scratch-dir write or text fed to a data reader, a `while read` that does more than print, other `while` loops, `case` and functions ([ADR 0006](adr/0006-unknown-and-inline-code.md), BLOCK-2 to BLOCK-4), `$( )` whose output is more than printed ([ADR 0006](adr/0006-unknown-and-inline-code.md), SUBST-4), `cd` out of the project followed by more than reads, a loop over a glob (once per session), edits to pi's `models.json` and recursive `rtk grep -r` over a tree with a `.env` still ask by design, and each one is a cost.

- **Subagents:** background asks are limited (a reply takes up to about half a second; a parent blocked over 15 seconds looks gone to its children), and artifact writes are not scoped to the child's own directory because the artifact id is not the run id.

- **Approve with a note:** Shift+Tab approves into per-edit approval, never auto, and does not exist without a TUI, so a "yes, but ..." note costs a round trip.

- **Telemetry gaps:** a dialog wait cannot be told apart from the user being away, `promptVersion` misses lane-line, rules-line and `modes/` table changes, and idle cost is measured per poll, not per session.

- **`subagent` input is not locked after a gate is approved:** another extension could rewrite it before pi-subagents runs it (see design: "another extension may rewrite tool input after our decision").

- **A custom pi-subagents `singleRunOutputBaseDir` is not read:** a relative single-child `output` written there is not judged, so a report can land in the project unchecked.

- **File lists that reach a reader are not all traced:** `while read` loops, `$(…)` (`cat $(ls)`) and a list file (`xargs cat < list.txt`) are not followed, like `cat $VAR`; ANSI-C escapes such as `$'\x2eenv'` are not decoded.

- **What a piped list names is not inspected (for future review):** in `cat list.txt | xargs cat` and `python3 -c '…' | xargs cat` the names the list holds are never checked, so a secret or outside path in it is read unasked.

- **Directory cases, for future review:**
  - A command after `||` is not judged from the starting directory: auto runs `cd sub && cp a ../x || cp a ../x`, whose second `cp` would write outside the project.
  - `cd -- <dir> && cat x` and, for an outside `<dir>`, `cd <dir>; cat x` still ask where `cd <dir> && cat x` can run.
  - A write through a link followed by `..` onto an unprotected file is not seen as an outside write: auto runs `echo > link/../f`. `cp`, `tee` and `sed -i` ask there only when `f` exists, as an outside read.

- **Python, for future review:**
  - A path assigned in both arms of an `if`, a parser returned from a function, and options that are not literals (`type=lambda`, subcommands) still ask.
  - The *python `while` loops* session grant applies in plan mode too.
  - Auto runs a script that reads a zip member by a computed name (a loop over `namelist()`) or through an alias of the archive, so a secret member is not seen there. Default and plan ask.
- **A project answer that cannot be saved, for future review:** when a subagent picks *always … in this project* for read folders, fetch hosts or exact commands and the rules file cannot take it, the session fallback is held by the subagent only, and `/permissions` in the session does not list it.

- **The current directory is followed only so far:** reads are judged from every directory a `cd` may leave the shell in, at most eight; beyond that some are dropped, so a path that only matters there is not seen, and a line with hundreds of conditional `cd`s takes tens of seconds to judge (both for future review). A `cd` after `&&`, followed by `;`, or one inside a loop or `if`, keeps the earlier directory possible even when it would have worked, which can add an ask (`for d in a b; do cd "$d"; ls; cd ..; done; ls`).

- **Redirects and write lines, for future review:**
  - Redirects are paired with their own command only on a line without groups, compound commands, substitutions, heredocs or an unknown directory. Elsewhere every directory of the line counts, which can add an ask.
  - A line that writes and spells a protected directory asks even when nothing lands there: `env -C .git true > x`.
  - A writing command's own output redirect also counts as its operand, where the command runs: `env -C <dir> tee a > log` judges `log` in `<dir>` too.
  - The target of an input redirect inside a quoted nested script (`sh -c 'tee out < /etc/x'`) still counts as a write.
  - Inline code in a line with an output redirect (`node -e '…' > log`) is not read.
  - `git -C <dir>` moves the file of `git config -f`, not the other paths git writes: auto runs `git -C .git init x`.
  - `GIT_CONFIG=<file> git config …` is not read as a write of `<file>`.

- **Stacked `os.chdir` calls, for future review:** inline python's moves are not composed, so after `os.chdir("a"); os.chdir("b")` a name is not judged under `a/b` (a link there into a secret is not seen in auto).

- **Substituted directories:** only `$(pwd)` and `$(echo <word>)` are read. After any other substitution or variable (`cd "$X"`, `cd $(cat d)`) the place is unknown: auto runs and writes there without asking (deletes, secret names and protected paths still ask), and a glob there (`cat .ne*`) is not matched against secret names under home.

- **Many here-strings on one line are slow:** about 1,500 `<<< a` in one command take tens of seconds to judge.

- **Whole-text approvals ignore the directory:** a remembered exact line (also `BashExact(…)`) is not checked against where its commands run.

- **A tilde inside quotes is treated like an unquoted one:** `cat "~root"` asks (fails closed).

- **Heredoc bodies can add an extra ask:** in a command that also redirects.

- **Rulebook evidence and judge ([ADR 0010](adr/0010-rulebook.md)):**
  - A bash write other than an output redirect or `sed -i` (`cp`, `mv`, a script, `perl -i`) is not counted as an edit, so a test run before it still counts as evidence for an `unless-ran` rule.
  - A subagent call counts as an edit whatever the child did, so a read-only scout also makes an earlier test stale (one extra correction). A background subagent that edits after the parent's next test is not seen at all.
  - Evidence needs the test command to decide the line's exit code: `set -o pipefail; npm test | tail` is correct but not counted, so the rule fires.
  - The evidence judge sends the claim, the command and the end of its output to the judge model's provider. Command output can steer it into a "yes" that silences a fire.
  - A judge that cannot answer fires the rule (`"by":"no verdict"`), for now: if that turns out noisy (a slow or flaky judge model), review whether the evidence should stand instead.
  - A slow (catastrophic) regex is not caught at load: JavaScript cannot interrupt one, and the 20 000-character scan cap only bounds its input.
