# Changelog

## 0.1.2 - 2026-12-25

### Fixed

- Command names, options and assignment targets are colored under pi's `dark` and `light` themes, and any
  other theme that gives plain text a color of its own.
- A `<<` with no terminator line is shown as shell, so the commands after `echo "<<X"`, `# <<X` or `$((1<<X))`
  no longer look like a string, a comment or another language.
- A heredoc delimiter such as `END.txt` or `EOF-1` is read in full, so the lines after the terminator are
  shell again.
- After `sudo -n`, `sudo -E`, `env -i`, `time -p` and the like, the command is colored, not its argument.
  `xargs -I {}` keeps its command too.
- A heredoc that mentions `constructor` or `__proto__` no longer throws.
- A very long heredoc line no longer stalls the language guess.

## 0.1.1 - 2026-12-09

### Fixed

- Assignment targets in a Python, Ruby or Perl heredoc (`rows` in `rows = [1, 2]`) are colored again on
  pi 1.8 and later. pi's highlighter now wraps plain text in a reset to the default color, which was read as
  "the grammar already colored this name".

## 0.1.0 - 2026-11-17

First public release.

- Publishes a command highlighter for the process under
  `Symbol.for("pi.shell-highlight.v1")`; other packages load it with
  `import { HIGHLIGHTER_KEY } from "pi-shell-highlight/highlight.ts"`.
- Colors the word in command position (start of line, after `|`, `&&`, `;`, and
  after a precommand such as `sudo`, `env`, `rtk`), options, and a heredoc body
  by its language.
- `<<<` here-strings are not read as heredocs, so the lines after them are
  shell.
- Prose that begins with Select or Update is not colored as SQL unless it has
  a SQL shape, such as a `from` clause.
