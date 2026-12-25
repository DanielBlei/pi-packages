# 0003. Writing

- **Status:** accepted, 0.2.0; amended 0.3.1
- **Rules:** WRITE-1 to WRITE-3, TEMP-1, TEMP-2, OUT-1, PROT-1 ([0001](0001-ground-rules.md))

## Decision and why

- **Project and repository.** Under version control, so auto writes and deletes
  there (`rm -rf src` runs). The repository counts (a recursive delete outside the current directory still asks), not only the directory pi
  started in: in a monorepo, root files are part of the same work.
- **Scratch.** Each session gets a scratch dir, writable in every mode, so plan
  mode has room for notes and repros. Deleting inside it is free. A continued
  session keeps its dir; a dir nothing used for 14 days is swept at startup.
- **Temp.** Shared with other programs. What the session creates is its own, so
  it may change and delete it, for as long as it is the same file it made; what
  was already there is not. `jiti` holds pi's
  compiled extensions (a write there changes pi-keeper itself), and `pi-*` and
  `claude-*` belong to other sessions.
- **Elsewhere.** Asks, tool caches included: caches hold code that runs later,
  and writing to one by name is rare.
- **Protected paths.** Hooks, `.git/config`, `.pi/` and shell rc files change how
  later commands behave, so they ask even inside a handed-over folder.
- **Wiping a repository** takes `.git` with it, history and hooks included, so
  `find . -delete` and `find . -exec rm … +` ask. Only when nothing narrows the
  find (`-type f`, `-mindepth`, `-depth`, `-xdev`, `-mount` and `-print` do not)
  and a start path holds a `.git` or lies above the project. `find build -delete`
  and `find . -name '*.pyc' -delete` run.
- **Plan mode** writes only the plan file and scratch: it is research.
- **Links.** A path is not judged by its text alone when the kernel would go
  elsewhere: a `..` that cancels a symlink, a dangling link, or a write through a
  link made earlier in the same command. Parallel calls are checked before any
  runs, so a link made by one is invisible to another; only an OS sandbox would
  close that. The analysis assumes bash.

**A `>` in a text is not a write.** When every command of a line only reads and
each redirect names a plain, unprotected file, a protected path in it is being
read: `jq 'select(.a > 1)' <session file>` runs. Any other line that names a
protected path next to a `>` or a write word still asks, since a program nested in
an argument (`awk '{print > "…"}'`, `eval`) can't be listed.

## Alternatives

- **All of temp writable.** Lets the agent change `jiti` or another session's dir.
- **Never delete in temp.** Cleaning up your own build dir would prompt: no harm.
- **Codex CLI** `workspace-write` lets commands write the workspace and the temp
  dir by default (recall). **Claude Code** auto-approves its own plan and memory
  files and limits file tools to the working directories plus
  `additionalDirectories` (verified).
