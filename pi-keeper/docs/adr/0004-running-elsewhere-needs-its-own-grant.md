# 0004. Running elsewhere needs its own grant; read grants only read

- **Status:** accepted, 0.1.4
- **Context:** In auto, `cd ../other && make` or `git -C ~/repo commit` ran once
  reading there was granted: a read grant became a licence to run code and let
  it write anywhere in that tree. That is Reach under a label that says "read".

## Decision

- In auto, a command that is not read-only, run in a directory outside the
  project (`cd`, `pushd`, `git -C`, `make -C`, `npm --prefix`, `pnpm -C`,
  `yarn --cwd`), asks (`outsideCwdRun`). Reads there stay under the read rules.
- The dialog offers *Yes, allow running commands in `<dir>/` this session*,
  never for `/`, home or its ancestors. Dangerous commands, secrets and writes
  that leave `<dir>` still ask.
- The cwd's own git repository counts as the project for this rule: pi started
  in `repo/pkg` may run `cd .. && npm test`. Reading there still asks once.
- Scratch, temp and granted run dirs are runnable.

## Consequences

- A read grant reads. Running needs one more answer, once per directory.
- A run grant also lets bash write and move inside `<dir>` (running `make`
  there writes anyway); the write and edit tools still ask there.
- Running a script by path (`~/x/run.sh`) or with flags such as
  `--manifest-path` or `GIT_DIR=` is not seen as running elsewhere.

## Alternatives

- **Treat a read grant as a run grant.** The old behaviour; the label misled.
- **Ask for every command after a `cd` out.** Already the default-mode rule;
  in auto it would prompt for `ls` and `grep` there: no harm.
- **Not counting the repository root.** In a monorepo every root-level build
  from a package would ask, for files under the same version control.
- **Claude Code** treats a `cd` outside the working directories as needing its
  own Read rule, prompts for `cd` with `git` into another directory because
  hooks may run, and extends the boundary with `additionalDirectories`
  (verified). **OpenCode** checks a shell's working directory against
  `external_directory`, allowed by default (verified).
