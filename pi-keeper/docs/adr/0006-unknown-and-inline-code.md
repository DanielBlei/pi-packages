# 0006. Unknown commands, expansion and inline code

- **Status:** accepted, 0.2.0. Python script files are read since the release after it. SUBST-1 to SUBST-4, BLOCK-1 to BLOCK-4 and the wider CODE-2 since 0.2.4; amended 0.3.1.
- **Rules:** UNKNOWN-1, UNKNOWN-2, CODE-1, CODE-2, UI-3 ([0001](0001-ground-rules.md))

## Decision and why

- **Identify the danger, not the unknown.** `rm -rf $X` asks: the delete is
  visible. `eval "$x"` or `git $x` runs in auto: nothing dangerous is identified,
  and asking for everything unreadable would defeat auto.
- **Allow rules fail closed.** The read-only classifier, remembered rules, grants
  and the expander allow only what they read with certainty.
- **Hazard checks read what will run:** the text, what variables and loops expand
  to, and the visible effects of inline code. Text they read can only add an ask,
  never allow. So `x=push; git $x` asks, and `rm -rf cw$n` in a loop over known
  names in scratch runs.
- **Inline code is judged by its effects**, the same answer as the shell version,
  whatever the language. Python is parsed with its own `ast`, never run, in an
  isolated interpreter from outside the project. A literal argv given to
  `os.exec*`, `os.spawn*` or `pty.spawn` is judged as that command.
- **Escapes are read as bash reads them.** In double quotes a backslash escapes
  only `$`, a backtick, `"`, `\` and a newline; an escaped `$` or backtick is
  text, but a command may run that text (`npm exec -c`, `trap`, `git -c alias.x=!…`).
  So it is read as a substitution unless every command of the line only prints or
  searches (`echo`, `grep`, `cat` and the like). A `$(` in single quotes still asks.
- **Python script files are read** as inline code. Allowed only for a regular file
  of yours, not a link, of bounded size and plain UTF-8, with literal arguments,
  and no module in its directory named like one of python's own, which it may load
  later than at its start. A file written
  earlier in the same command by a quoted heredoc is judged by that text, if that
  write surely happens (nothing can skip it, and the file can be written); any other
  earlier write means it is not read. python2 is not analyzed.
- **A path counts as literal when it can only hold literals:** a name bound once in its
  scope, by python's scoping rules; a helper's parameter, judged once per call, when every
  use of the helper is a direct call; `str()` of such a path; `Path(…).open()`, judged by
  its own mode; `__file__` of a script file; an `argparse` option, when the parser is built
  from literals in one block (it is then run on the known arguments). A name bound twice is computed, so it asks: a wrong guess would hide a
  secret. Node files stay unread: that needs a parser this package does not have, and
  models can be told to write python instead (`prompts/plan-mode.md`).
- **What a script visibly does counts in every mode** for dangers, privilege
  escalation, secrets and project ask and deny rules, also when a rule allows the
  command. A token that only reaches a request, a test or a comparison is not a
  printed credential (SEC-1).
- **A script that cannot be read hides nothing.** It stays in the expanded command as
  typed, so command rules and hazard checks still read the rest of the line.
- **Names that python prints** are computed, so a pipe into a command that reads file
  names from its input (`xargs`, `sort --files0-from`, `git cat-file --batch`) asks.
- **Check and run.** Calls of one session that run in parallel are checked before
  any runs, so a scan is refused while another call may be writing in the script's
  directory, and such a write asks while a scanned run is going. Limit: another
  process (a child, an earlier background job, you) can still change the file or
  add a module in between. That is outside an accident guard.

## Command substitution

`$(…)` used to ask always in default and plan. Its commands are now judged like any
others, and only its output is unknown. These rules are for what may run unasked; auto
runs unknown commands anyway (UNKNOWN-2), and reads the expanded text to find dangers.

| ID | Rule |
|---|---|
| **SUBST-1** | `$((…))` on plain numbers runs. A name in it asks: its value may be an expression that runs a command |
| **SUBST-2** | A substitution runs when its commands may run and its output is only printed: an argument of `echo` or `printf`, directly or through a variable, piped at most into a reader of text |
| **SUBST-3** | `$(pwd)` and `$(git rev-parse --show-toplevel)` are judged as the directory they name |
| **SUBST-4** | Output that decides anything else asks: a file name, an option, a loop's words, a command, or any part of a script or its arguments. A file may name a secret |

## `if` and `while read` blocks

A block is no harm by itself (ADR 0001): what counts is what its commands can touch. A `for` loop over
known words is unrolled; an `if` is read as all its parts in a row, since any of them may run.

| ID | Rule |
|---|---|
| **BLOCK-1** | An `if` runs when each condition and each branch may run. One part that asks or is denied decides for the whole block |
| **BLOCK-2** | What only a branch sets is not known after it: an assignment in a branch asks, and so does a `cd`, except in the last branch of a block that ends the command. So does a folder made in a branch when the command also has a `cd`. A script written in the same command as an `if` is not read |
| **BLOCK-3** | `… \| while read -r x` and `while read -r x; do …; done < file` run when what they read may be read and the body only prints (`echo`, `printf`), as in SUBST-2. Any other command in the body asks: the names may be a secret's, and it shares the loop's input |
| **BLOCK-4** | Any other `while`, and `until`, asks: it may never end. `case`, `select` and functions ask: they are not read |

The output of a block may go to `/dev/null` or a pipe into a reader of text; anywhere else asks.

## Alternatives

- **A model call that reads the script.** Its text can instruct the judge, the race
  is longer, and the answer can't be tested. ADR 0001 rules a classifier out.

- **Ask whenever something is unresolved.** Prompts on `eval "$(ssh-agent -s)"`
  and most data scripts, naming no harm.
- **Ask for any `$` near a dangerous word.** Prompts on `oc get pods -n $NS`.
- **Claude Code** says its path rules "don't apply to arbitrary subprocesses that
  read or write files indirectly, like a Python or Node script" and points to its
  OS sandbox (verified). **Codex CLI** relies on the sandbox for scripts (recall).
