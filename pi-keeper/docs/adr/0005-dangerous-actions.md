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
- **A command is matched by its verb.** For the tools with subcommands, the first
  word that is one of the tool's verbs, read or write, decides: a resource,
  namespace or file named `delete` or `publish` changes nothing (`kubectl logs
  apply`, `terraform plan -out apply`, `npm view publish` run). The value of a
  known option is skipped. After an option pi-keeper does not know, a read verb
  may be its value, so a later write verb still asks.
- **The command inside a container is judged as a command of its own**: what
  follows `docker`/`podman exec <target>`, `compose exec <service>` and
  `kubectl`/`oc exec … --`, so `docker exec db dropdb x` asks. Its paths are not
  host paths, so the project and outside rules don't apply to them; a forced or
  recursive `rm` there still asks. What would only change the container runs:
  installs, `chmod`/`chown`, services, tool config (DANGER-5;
  `LOCAL_MACHINE_ROOTS` for the tools that do nothing else). Data loss,
  publishing, deploying, `git push` and cluster changes still ask.
- **A package launcher is judged as what it launches**: `npx`, `bunx`, `npm
  exec`, `pnpm dlx`/`exec` and `yarn dlx`/`exec`, with `wrangler@latest` or
  `firebase-tools` for the command's own name.
- **Downloaded text may be held, not run.** `R=$(curl …)`, `export V=$(curl … |
  jq -r .v)` and `echo "$(curl …)"` run: the harm is executing the text. It asks
  when the line could: a shell, interpreter, `eval`, `source` or a command runner
  anywhere in it, a command named by a variable or a path, a variable that makes
  programs run code (`PATH`, `LD_PRELOAD`, `GIT_SSH_COMMAND`), a substitution
  given to anything but `echo`, `printf`, `test` or `[`, and any line not read
  with certainty. There is no data flow analysis. Backticks ask only when
  `eval`, a shell or `source` gets them, or they are the command itself.
- **A dry run runs**: `--dry-run` with `kubectl`, `oc`, `helm`, and `npm`,
  `pnpm`, `yarn npm`, `cargo`, `uv` and `gradle publish` (`-m` too), and `wrangler
  deploy`. Yarn classic has none, so its `publish --dry-run` asks. So does
  `firebase deploy --dry-run`: its help says it may enable APIs on the project.
- **`set --list` and `set --local`** (`kubectl`, `oc`) print or edit a file, and
  run.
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

So that it stops growing, an entry is added only under these rules:

1. It names an existing DANGER row ([0001](0001-ground-rules.md)) and its harm.
2. A tool already listed gets its write verbs once, as a closed set, with rows
   of commands that must still run.
3. A new tool needs evidence from real sessions.

Anything else is a project `ask` rule (UI-3).

## Alternatives

- **Ask for every network send.** Noisy, and the body still would not be judged.
- **Ask for every cluster command that is not read-only**, context switches
  included. Prompts in routine work with no loss or leak behind them.
