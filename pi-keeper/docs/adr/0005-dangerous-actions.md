# 0005. Dangerous actions, cluster and network

- **Status:** accepted, 0.2.0; amended 0.3.1
- **Rules:** DANGER-1 to DANGER-6, CLUSTER-1, NET-1 ([0001](0001-ground-rules.md))

## Decision and why

- **git is read past its global options**, in one place, so `git --work-tree .
  push` is a push. The force spellings count like the short ones (`checkout -f`,
  `switch --discard-changes`, `restore ./`, `branch --delete --force`).
- **Unstaging runs.** `git restore --staged .` changes only the index; with
  `--worktree` it throws work away and asks.
- **Skipping hooks asks** (disarm): `--no-verify`, `git commit -n`, and a `-c` or
  `--config-env` that sets, for that one command, a key that runs a program
  (`core.hooksPath` above all). A value that runs nothing (empty, `true`,
  `false`, `cat`, `:`) runs, except for `core.hooksPath`, and so does
  `core.pager`: without a terminal git starts no pager.
- Dangerous commands ask in default and auto and are **never remembered**: a
  "don't ask again" on `git push` turns a one-time decision into a standing one.
- They are **denied in plan**: a plan is research, a dangerous step is never
  context gathering, and a dialog would invite the model to run it.
- **Privilege escalation is denied in every mode.** The model cannot type a
  password; you run it yourself.
- **Cluster changes without delete** (`apply`, `scale`, `patch`) still ask: they
  change a shared system others depend on. A future setting may let them run.
- **Login, new project and context switch run in auto.** They are ordinary steps,
  and a later destructive command still asks.
- **Plain network requests run in auto.** pi-keeper does not inspect what is
  sent; only a secret upload asks (SEC-1).

The command catalogue is `DANGEROUS_COMMANDS` in `extensions/modes/dangerous.ts`.

## Alternatives

- **Ask for every network send.** Noisy, and the body still would not be judged.
- **Ask for every cluster command that is not read-only**, context switches
  included. Prompts in routine work with no loss or leak behind them.
