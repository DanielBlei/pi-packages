# 0002. Reading and secrets

- **Status:** accepted, 0.2.0; amended 0.3.1
- **Rules:** READ-1, READ-2, SEC-1, PATH-1 ([0001](0001-ground-rules.md))

## Decision and why

- The project, its repository, temp and pi's own files are read freely: they are
  handed over, and a prompt there names no harm.
- The first read elsewhere asks once, with the session "yes" in the main list.
- Secrets ask in every mode, even where a rule or auto would allow the call,
  because approving once does not undo an exfiltration.
- Recursive searches over a tree that holds a secret, and uploads of a secret
  file, ask even when a rule covers the command. A secret file that git tracks
  is repository content and does not ask in searches.
- `git grep` reads only tracked files, so it runs. With `--untracked` or
  `--no-index` it is a recursive search, less what it skips through `.gitignore`.
- Printing a credential is the same harm as reading the file that holds it.
  Secret stores count (`vault kv get`, `pass show`, `op read`, cloud secret
  values, `gpg --export-secret-keys`); listing names and metadata does not.
- **Captured is not printed.** `T=$(gh auth token)`, a request header, and a pipe
  into `… login --password-stdin` keep the token out of the model's context, so
  they run. The exemption is narrow and only covers what is read with certainty:
  any other use of the variable in the line (`echo`, `| cat`, a file, `set -x`,
  a verbose `curl`), a heredoc or a subshell keeps the ask.
- A session "yes" for a secret covers that same file, or that command in that
  directory, only. In another mode it lifts the secret warning alone: an answer
  given in default does not let plan mode run what it would otherwise refuse.
- Outside reads can be granted per directory, never for `/` or a home ancestor:
  one answer there would cover nearly everything. The project option (a reviewed
  `Read(<dir>/**)` rule) is offered by default, in every mode: it grants reading
  only, and secrets still ask.
- A path is judged where it lands (`cd`, `pushd`, `-C`). A remembered or
  project command rule never covers a command run in an unknown or outside
  directory. An approval of the whole command text is not a command
  rule: it covers that exact line. Exceptions: the scratch dir, and git rules in
  a repository granted with *git in `<repo>/`*.
- A read at a location that cannot be known runs as a read-only command. A
  secret file name still asks.

Code: `isSecretFile` in `extensions/bash/paths.ts`, `readGrantDir` in `extensions/bash/outside-reads.ts`.
