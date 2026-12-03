/**
 * Program expander: turns a bash command with top-level literal assignments
 * and `for` loops into the straight-line text `P` that the rules judge.
 *
 *   x=docs; for f in a b; do wc -l $x/$f; done   ->   wc -l docs/a; wc -l docs/b
 *
 * This is a security boundary: `P` is read by the permission rules, so every
 * doubt is a refusal. A refusal returns the ORIGINAL text plus a `problem`, so
 * callers see exactly today's input. A command without a `for` loop or a
 * standalone assignment is returned untouched and without a problem.
 *
 * The expander has its own small lexer (`tokenize` drops the quote context it
 * needs) and checks its result against `tokenize` at the end: `tokenize(P)`
 * must succeed and must split `P` into the same simple commands and words.
 * `cmd < path` (a literal path) is judged as `cat path | cmd`, and a loop over
 * an unquoted glob expands against the cwd when `options.globs` is set.
 * A whole-unit `python3 -c '<script>'` (or `"<script>"` that bash passes on unchanged), `python3 - <<'DELIM'` or `cat <<'DELIM' | python3` (also `python`, `python3.N` and an
 * absolute path to one, with flags `-uBIEsSq`) is replaced by the
 * effect program of `analyzePythonScript` (`cat -- reads; ls -- lists; touch -- writes`). A `-c` script may
 * follow a pipe, whose output it reads as data; the producer stays in the text and is judged like any command, and
 * what the script prints may go only to `head` or `tail`.
 */

export { MAX_LOOP_WORDS, MAX_LOOP_BODIES, MAX_GLOB_WORDS, PROBLEMS, type ExpandOptions, type Program } from "./program/limits.ts";
export { isPlainShell } from "./program/python-scan.ts";
export { pythonHazardLines } from "./program/python-place.ts";
export { writesThroughNewLink } from "./program/links.ts";
export { expandCommand } from "./program/entry.ts";
