# 0004. Grants, remembered commands and running elsewhere

- **Status:** accepted, 0.2.0
- **Rules:** RUN-1 to RUN-3, GRANT-1, UI-1, UI-2 ([0001](0001-ground-rules.md))

## Decision and why

- **Running elsewhere asks.** A command that is not read-only, run outside the
  project (`cd`, `pushd`, `git -C`, `make -C`, `npm --prefix`), runs code and can
  write anywhere in that tree. A read grant never covers it: its label says read.
- **Two levels of folder grant:** *read* and *work in*. "Work in `<dir>`" means
  auto treats it like the project; one clear answer instead of separate grants
  for running, writing and deleting.
- **A grant covers only what its label says.**
- A path is judged where it lands (`cd`, `pushd`, `-C`). A remembered or
  project command rule never covers a command run in an unknown or outside
  directory. An approval of the whole command text is not a command
  rule: it covers that exact line. Exceptions: the scratch dir, and git rules in
  a repository granted with *git in `<repo>/`*.
- **Remembered commands.** A stored prefix names a command, not a flag set.
  Prefix matching on flags is unsound (`tsc --noEmit *` would cover
  `--outDir x`), so only the exact choice names flags. Interpreters, runners and
  removals are never remembered as prefixes: a prefix over `python` or `rm`
  grants arbitrary code; a versioned python (`python3.N`, `python3.Nt`) is the same interpreter,
  and a command in a container or pod (`docker run`, `kubectl exec`) is a runner.
  Shell keywords are never a remembered root, so a loop is
  remembered as its exact text. Project rules apply in default mode only,
  because planning should not inherit standing write permissions. `Read(<dir>/**)`
  rules grant no writing and apply in every mode.

## Alternatives

- **Treat a read grant as a run grant.** The label misleads.
- **Separate run, write and delete grants.** More precise, many more prompts.
- **Claude Code** treats a `cd` outside the working directories as needing its
  own Read rule and extends the boundary with `additionalDirectories`
  (verified). **OpenCode** checks a shell's working directory against
  `external_directory`, allowed by default (verified).
