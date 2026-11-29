# 0005. Inline python is judged by its visible effects; script files in 0.1.5

- **Status:** accepted, 0.1.4. Script files deferred to 0.1.5.
- **Context:** The strict python analyzer allows only scripts it can fully read.
  Default and plan ask for the rest, but in auto the rest ran unchecked:
  `shutil.rmtree("~/x")`, `os.system("git push")`, `print(open(".env").read())`.

## Decision

- In auto, `python-hazard.ts` parses inline python with python's `ast` in
  `python3 -I -S` from an empty dir. It never runs or imports the script.
- It reads the strict analyzer's shapes and the ones that analyzer refuses
  (extra words, redirects, unquoted and `<<-` heredocs, here-strings,
  `echo ... | python3`, `$(...)`, runners). The parser is a `python3` from
  `PATH` outside the project, never the project's venv; with none, it asks.
- Names bound once to a literal, and loops over a literal `glob` or listing,
  are resolved (`p = "~/.bashrc"`; `for f in glob("build/*.o")`).
- Visible effects become shell lines that only hazard checks read: writes as
  `touch`, deletes as `rm`, reads as `cat`, `os.system` and `subprocess` as their
  text, environment dumps as `env`, a credential variable as `echo "$NAME"`.
- An unresolved delete or command (`os.remove(name)`, `exec(code)`,
  `subprocess.run(cmd)`) asks; an unresolved write path is left out, as for
  `tee $OUT`. A scan that fails to run asks.
- `node`, `deno`, `perl` and `ruby` one-liners: `child_process` asks; a delete
  or rename runs only on a plain project path; a write asks when its path may
  leave the project or is a protected name; reading a secret file asks.

## Consequences

- Ordinary scripts (read the project, write inside it, run `npm test` through
  `subprocess`) run; harms ask.
- Not seen: script files (`python3 x.py`, `node build.js`), obfuscated code,
  effects inside libraries (`df.to_csv`, `sqlite3 ... drop table`, HTTP calls).
- **Deferred to 0.1.5:** scanning the script files the agent runs, starting with
  `python3 /tmp/x.py` the agent just wrote. Reason: a file can change between
  the check and the run, and tying a scan to the file needs its own design.

## Alternatives

- **Ask for every unread script in auto.** Prompts on most data-wrangling
  one-liners: no harm named.
- **Run it in a sandbox.** Not available in pi.
- **Claude Code** says its path rules "don't apply to arbitrary subprocesses
  that read or write files indirectly, like a Python or Node script", and points
  to its OS sandbox (verified). **Codex CLI** relies on the sandbox for scripts
  (recall).
