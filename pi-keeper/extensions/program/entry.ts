/**
 * Program expander: turns a bash command with top-level literal assignments
 * and `for` loops into the straight-line text `P` that the rules judge.
 *
 *   x=docs; for f in a b; do wc -l $x/$f; done   ->   wc -l docs/a; wc -l docs/b
 *   if [ -f a ]; then cat a; else ls; fi         ->   [ -f a ]; cat a; ls
 *
 * This is a security boundary: `P` is read by the permission rules, so every
 * doubt is a refusal. A refusal returns the ORIGINAL text plus a `problem`, so
 * callers judge the command as typed. A command without a block or a
 * standalone assignment is returned untouched and without a problem.
 *
 * The expander has its own small lexer (`tokenize` drops the quote context it
 * needs) and checks its result against `tokenize` at the end: `tokenize(P)`
 * must succeed and must split `P` into the same simple commands and words.
 * `cmd < path` (a literal path) is judged as `cat path | cmd`, and a loop over
 * an unquoted glob expands against the cwd when `options.globs` is set.
 * `$(…)` is taken out first (substitution.ts).
 * An inline python run in one of the forms of python-scan.ts (`python3 -c '<script>'`, `python3 - <<'DELIM'`,
 * `cat <<'DELIM' | python3`), or a run of a script file, is replaced by the effect program of
 * `analyzePythonScript` (`cat -- reads; ls -- lists; touch -- writes`). A `-c` script may follow a pipe, whose
 * output it reads as data; the producer stays in the text and is judged like any command, and what the script
 * prints may go only to `head` or `tail`.
 */

import { tokenize } from "../bash/tokenizer.ts";
import { PROBLEMS, OversizeRefusal, Refusal, type ExpandOptions, type Program } from "./limits.ts";
import { lex, type Lexed, type Unit } from "./lex.ts";
import { ASSIGN_WORD, DIR_BUILTINS, checkText, hasOwn, leadingAssignments, rawOf, type Cx } from "./render.ts";
import { checkExpanded, renderSeq, splitKeywords } from "./glob-loops.ts";
import { scanPython, type PySegment } from "./python-scan.ts";
import { checkOutput, checkScripts, foldSubstitutions } from "./substitution.ts";
import { isConstruct, isFileRun, placePython, withPlaces } from "./python-place.ts";

/** A loop may run python again after a later `cd`, and a branch may skip one: then no directory change is allowed anywhere. The problem, if there is one. */
function loopDirProblem(lexed: Lexed): string | undefined {
	if (!lexed.units.some((u) => ["for", "if", "while"].includes(u.words[0]?.cooked ?? ""))) return undefined;
	const word = lexed.units.flatMap((u) => u.words).find((w) => DIR_BUILTINS.has(w.cooked));
	return word === undefined ? undefined : PROBLEMS.pyDir(word.cooked);
}

/** The expansion proper: lex, check against `tokenize`, render, place python, check the result. Throws a Refusal on any doubt, except that a script file it can't analyze stays as typed, with `problem`. */
function expandStrict(
	source: string,
	segments: readonly PySegment[],
	options: ExpandOptions,
	modules: Set<string>,
	folded: boolean,
): { text: string; problem?: string } {
	const command = withPlaces(source, segments);
	for (const key of ["IFS", "BASH_ENV", "ENV"]) {
		if (hasOwn(options.env, key)) throw new Refusal(PROBLEMS.envVar(key));
	}
	checkText(command);
	const lexed = lex(command, true) as Lexed;
	const moves = segments.length > 0 || lexed.units.some((u) => isFileRun(command, u)) ? loopDirProblem(lexed) : undefined;
	if (moves !== undefined && segments.length > 0) throw new Refusal(moves);
	// a script written in a branch may not be the one that runs
	if (segments.some((segment) => segment.writes) && lexed.units.some((u) => u.words[0]?.cooked === "if"))
		throw new Refusal(PROBLEMS.pyOther);

	// `tokenize` must see the same simple commands the expander sees.
	const original = tokenize(command, options.scratch);
	if (original !== null) {
		const same =
			original.length === lexed.units.length &&
			original.every((segment, n) => {
				const mine = (lexed.units[n] as Unit).words.map((w) => w.cooked);
				return segment.argv.length === mine.length && segment.argv.every((arg, m) => arg === mine[m]);
			});
		if (!same) throw new Refusal(PROBLEMS.mismatch);
	}

	const units = splitKeywords({ text: command }, lexed.units);
	const bound = new Set<string>();
	const c: Cx = { text: command, opts: options, units, bound, env: options.env, bodies: 0, assignWords: 0, everBound: new Set() };
	for (const u of units) {
		const raws = u.words.map((w) => rawOf(c, w));
		for (const raw of raws.slice(0, leadingAssignments(raws))) {
			bound.add((ASSIGN_WORD.exec(raw) as RegExpExecArray)[1] ?? "");
		}
		const name = raws[0] === "for" ? u.words[1] : raws[0] === "while" ? u.words.at(-1) : undefined;
		if (name !== undefined) bound.add(name.cooked);
	}

	const body = renderSeq(c, 0, units.length, new Map(), { body: false, noCd: false }, "", undefined, false);
	if (folded) {
		// before a script is read: its arguments count as known there
		checkScripts(segments.map((segment) => segment.script + segment.tail));
		checkOutput(body);
	}
	const placed = placePython(body + lexed.trailing, segments, options, modules, moves);
	try {
		checkExpanded(c, placed.text, options.scratch);
		if (folded) checkOutput(placed.text);
	} catch (error) {
		// the script that could not be read is what the user is told about
		throw error instanceof Refusal && placed.problem !== undefined ? new Refusal(placed.problem) : error;
	}
	return placed;
}

/**
 * Expand top-level literal assignments and `for` loops of `command` into the
 * text the rules should judge. See the file header.
 */
export function expandCommand(command: string, options: ExpandOptions): Program {
	const folded = foldSubstitutions(command, options);
	if (folded === undefined) return expandConstructs(command, options);
	const { text, problem, modules, oversize } = expandConstructs(folded, options, true);
	if (problem === undefined) return { text, changed: true, ...(modules === undefined ? {} : { modules }) };
	// judged as typed, for what is wrong there or else with the output
	const typed = expandConstructs(command, options);
	const says = typed.problem === PROBLEMS.substitution || (typed.problem === undefined && /^what `\$|python/.test(problem));
	// the size counts even where another problem is the one to tell
	return { ...typed, ...(says ? { problem } : {}), ...(oversize === true ? { oversize } : {}) };
}

function expandConstructs(command: string, options: ExpandOptions, folded = false): Program {
	let segments: PySegment[] = [];
	let hasConstruct = false;
	try {
		segments = scanPython(command);
		const probe = lex(command, false);
		hasConstruct = segments.length > 0 || (probe !== null && probe.units.some((u) => isConstruct({ text: command }, u)));
	} catch (error) {
		if (error instanceof Refusal) return { text: command, changed: false, problem: error.message };
		hasConstruct = false;
	}
	if (!hasConstruct && !folded) return { text: command, changed: false };
	try {
		const modules = new Set<string>();
		const { text, problem } = expandStrict(command, segments, options, modules, folded);
		return {
			text,
			changed: text !== command,
			...(problem === undefined ? {} : { problem }),
			...(modules.size > 0 ? { modules: [...modules] } : {}),
		};
	} catch (error) {
		const problem = error instanceof Refusal ? error.message : PROBLEMS.internal;
		return { text: command, changed: false, problem, ...(error instanceof OversizeRefusal ? { oversize: true } : {}) };
	}
}
