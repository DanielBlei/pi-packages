# 0006. Unknown commands, expansion and inline code

- **Status:** accepted, 0.2.0. Script files deferred to 0.2.1.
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
  isolated interpreter from outside the project.
- **Script files are not read** until 0.2.1: a file can change between the check
  and the run, and tying a scan to the file needs its own design. The first case
  to cover is `python3 /tmp/x.py` the agent just wrote.

## Alternatives

- **Ask whenever something is unresolved.** Prompts on `eval "$(ssh-agent -s)"`
  and most data scripts, naming no harm.
- **Ask for any `$` near a dangerous word.** Prompts on `oc get pods -n $NS`.
- **Claude Code** says its path rules "don't apply to arbitrary subprocesses that
  read or write files indirectly, like a Python or Node script" and points to its
  OS sandbox (verified). **Codex CLI** relies on the sandbox for scripts (recall).
