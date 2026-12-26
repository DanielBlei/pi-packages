# 0001. Ground rules

- **Status:** accepted, 0.2.0; amended 0.3.1
- **Context:** Rules had been added one hole at a time and were spread over
  several documents that disagreed. Two failures cost the same: a missed harm,
  and a prompt that protects nothing.

## Mission

pi-keeper keeps a well-meaning agent inside what you handed it. It asks before
the agent loses, leaks, reaches or disarms something you did not hand over, and
otherwise stays out of the way. It is an accident guard, not a sandbox.

| Harm | Meaning |
|---|---|
| **Lose** | delete, move or overwrite what was not handed over |
| **Leak** | a secret or credential enters the model's context or is sent away |
| **Reach** | change or run things beyond what was handed over, shared systems included |
| **Disarm** | change what governs later behaviour: hooks, `.pi/`, shell rc files, tool config |

**Principle (auto):** the project, its repository and temp are handed over, so
work flows. Ask when a **danger is identified**. Something merely unknown is not
a reason to ask. A prompt that names no harm is a bug, like a missed harm.

**Non-goals:** containing a hostile model (use a container or VM), judging
whether an action matches the request (there is no classifier), and managing
credentials.

## Rules

`run` no prompt, `ask` a dialog, `once` asks the first time per session, `deny`
blocked, `block` blocked with an id the model can escalate
([0011](0011-agentic-mode.md)), `no run` ask or deny.

| ID | Rule | default | auto | agentic | plan |
|---|---|---|---|---|---|
| **READ-1** | Read the project, its repository, temp, pi's session and skill files, granted folders | run | run | run | run |
| **READ-2** | Read anywhere else; a glob is judged by its directory and its matches, with or without `rtk` | once | once | run ([AGENT-2](0011-agentic-mode.md)) | once |
| **SEC-1** | Secret file read, search or upload; environment dump; printing a token or credential; a file named by a flag (`-o jsonpath-file=`) counts as reading it; a token sent in a request header is normal API use and falls under NET-1. A token captured into a variable, or piped into a login that reads stdin, is not printed, unless the same line then shows, traces or writes it | ask | ask | block | ask |
| **WRITE-1** | Write or edit tools in the project or its repository (shell commands follow RUN-2) | ask | run | run | deny |
| **WRITE-2** | The session's scratch dir and plan file; outside plan mode, other trusted pi-keeper temp dirs too | run | run | run | run |
| **WRITE-3** | Subagent report folders, from the parent session (a child may always write its own report, [0007](0007-trust-boundaries.md)) | ask | run | run | deny |
| **TEMP-1** | Create in temp (`$TMPDIR` and `/tmp`); change or delete what this session created | ask | run | run | no run |
| **TEMP-2** | Change or delete what was already in temp; code caches (`jiti`, `node-compile-cache`, `claude-*`, and `pi-*` other than pi-keeper's own temp dirs); anything through a link | ask | ask | block | no run |
| **OUT-1** | Write or delete anywhere else, tool caches included | ask | ask | block | no run |
| **PROT-1** | Protected paths (`.git/hooks`, `.git/config`, `.pi/`, keeper rules, shell rc), even in a handed-over folder; a `find` that deletes all of a repository (`find . -delete`, `.git` included) | ask | ask | block | deny |
| **RUN-1** | Read-only commands | run | run | run | run |
| **RUN-2** | Other commands in the project or repository, deletes included | ask | run | run | ask |
| **RUN-3** | A command that is not read-only, run elsewhere | ask | ask | block | ask |
| **GRANT-1** | "Work in `<dir>`": auto treats `<dir>` like the project (read, write, run, delete); danger, secrets and protected paths still ask. In default and plan it grants reading only | ask | run | run | ask |
| **DANGER-1** | Git push and history rewrite (`rebase`, `--amend`, `reset --hard`, `update-ref -d`, …); finishing or leaving a started rebase is not one | ask | ask | block | deny |
| **DANGER-2** | Publish, deploy, download-and-run: registry publishing (images, charts and packages included), `git subtree push`, `git lfs push`, `gh repo create --push`, the `deploy` verb of hosted CLIs (firebase, netlify, fly, wrangler, serverless) and `vercel --prod`; download-and-run includes `$(curl …)` or `$(wget …)` unless the line only holds or prints the text | ask | ask | block | deny |
| **DANGER-3** | Destroying shared things (`oc delete`, volume prune, cloud delete, `DROP`) | ask | ask | block | deny |
| **DANGER-4** | Cluster changes without delete, a closed list: `apply`, `create`, `replace`, `patch`, `edit`, `scale`, `autoscale`, `set`, `expose`, `rollout` (not `status` or `history`), `drain`, `cordon`, `uncordon`, `taint`, `certificate approve`/`deny`, `new-app`, `tag`, `secrets link`, `adm prune --confirm`, `adm policy`, `policy add-*`/`remove-*`, and `helm install`/`upgrade`/`rollback`. Exempt, and run: `label`, `annotate`, `run`, `cp`, `start-build`, `import-image`. `--dry-run` (client or server, not `none`) runs | ask | ask | block | deny |
| **DANGER-5** | Changing the machine: global or user-wide install and global uninstall (`npm -g`, `pip --user`, `pipx`, `uv tool`, `cargo install`, `go install x@version`, `gem`, `brew`), `crontab`, `npm config set`, `pi install`. `cargo install --path` and `go install ./...` run. Inside a container (`docker exec`, `kubectl exec`) installs, permissions, services and tool config change that container, not your machine, and run | ask | ask | block | deny |
| **DANGER-6** | `sudo` and other privilege escalation | deny | deny | deny | deny |
| **CLUSTER-1** | Log in, new project, switch project or context | ask | run | run | ask |
| **NET-1** | A network request with no secret (the body is not inspected) | ask | run | run | ask |
| **UNKNOWN-1** | Danger visible, target unknown (`rm $X`, `oc delete $x`, `os.remove(name)`) | ask | ask | block | no run |
| **UNKNOWN-2** | Nothing dangerous identified (`eval "$x"`, `$cmd`, `tee $OUT`, `git $x`, `exec(code)`) | ask | run | run, unless too large to check ([AGENT-11](0011-agentic-mode.md)) | no run |
| **CODE-1** | Inline `python`, `node`, `perl`, `ruby`, `deno`: a visible effect gets the same answer as the shell version. Literal arguments are known to the script. Analyzed python may run in an approved directory or a temp directory of yours, if nothing there would shadow a module it loads | per effect | per effect | per effect | per effect |
| **CODE-2** | A python script file (`python`, `python3`, `python3.N`) is read and judged as inline code where the command names it: with flags, in quotes, a subshell, `sh -c`, a literal variable or a loop, or behind a wrapper; other files and languages are not read. In auto a target that a project script computes is judged as a project file (RUN-2), so a danger the script names still asks | run if proven read-only, else ask | run unless a danger is seen | run unless a danger is seen, block if not read to its end ([AGENT-11](0011-agentic-mode.md)) | run if proven read-only, else ask |
| **UI-1** | A session "yes" is in the main list of a dialog, never behind *More…*. The first outside read offers, in order: yes, this directory in this project, this directory this session, all outside reads this session, no | all | all | all | all |
| **UI-2** | No grant is offered for `/`, home or its ancestors | all | all | all | all |
| **UI-3** | Project `ask` and `deny` rules apply in every mode; allow rules allow only what they fully read | all | all | all | all |
| **UI-4** | With no user to ask, `ask` becomes deny | all | all | all | all |
| **UI-5** | The permission dialog, the review of a project's allow rules, each page of the rulebook review, the pi-cc-extensions fix and the Yes rows of the plan approval ignore Enter until 500 ms after they opened and after the last key that is not navigation (arrows, page keys, Home, End, Esc, the mode shortcut), so a message being typed approves nothing. `j`, `k` and the digits of the plan approval move the selection but count as typing, as does an ignored Enter. Esc is never delayed, and neither is sending a note on the plan, which approves nothing | all | all | all | all |
| **PATH-1** | `@path` and `file://` spellings are judged as the plain path | all | all | all | all |

A secret ask offers a session "yes" for that same file or command (UI-1).

When a plan is put to the user is PLAN-1 to PLAN-4 in [0008](0008-frozen-prompt-prefix.md).

## Limits

pi-keeper reads a command before it runs, so it does not catch:

- obfuscated code, and effects inside libraries;
- what a network request sends in its body;
- commands hidden in `make`, aliases, package scripts, or script files other than python (CODE-2);
- a python script reached another way: a glob, brace, `$PWD` or `$(…)` in its name, piped or redirected into `python3`,
  `-m`, a directory, a shebang, `find -exec`, `xargs` or `uv run` (these run in auto);
- a python script that another process changes between the check and the run ([0006](0006-unknown-and-inline-code.md));
- anything under UNKNOWN-2, which runs in auto by design.

A user setting for how strict auto is (cluster changes, unknown commands,
network sends) may come later; no version is set.

## Alternatives

- **"Stop what you didn't ask for and can't undo".** pi-keeper can't see the
  request, and a leak is not about undo.
- **A classifier that compares the action with the request.** Claude Code's auto
  mode does this ("a background classifier checks that they align with your
  request", verified, code.claude.com/docs/en/permissions). A second model per
  call; a non-goal.
- **An OS sandbox.** Codex CLI's `workspace-write` confines writes to the
  workspace and `writable_roots` (verified, Codex sandboxing docs). pi has no
  sandbox to build on.
- **Pattern rules only.** OpenCode: allow, ask and deny per action and pattern,
  default allow, `.env` reads ask (verified, opencode.ai/docs/permissions). No
  notion of harm decides what the defaults cover.
