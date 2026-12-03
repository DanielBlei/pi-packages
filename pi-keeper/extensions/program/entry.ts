/** Expands a command. */

import { tokenize } from "../bash/tokenizer.ts";
import { PROBLEMS, Refusal, type ExpandOptions, type Program } from "./limits.ts";
import { lex, type Lexed, type Unit } from "./lex.ts";
import { ASSIGN_WORD, DIR_BUILTINS, checkText, hasOwn, leadingAssignments, rawOf, type Cx } from "./render.ts";
import { checkExpanded, renderSeq, splitDo } from "./glob-loops.ts";
import { scanPython, type PySegment } from "./python-scan.ts";
import { isConstruct, isFileRun, placePython, withPlaces } from "./python-place.ts";

/** A loop may run python again after a later `cd`: then no directory change is allowed anywhere. */
function checkLoopDir(lexed: Lexed): void {
	if (!lexed.units.some((u) => u.words[0]?.cooked === "for")) return;
	for (const u of lexed.units) {
		const word = u.words.find((w) => DIR_BUILTINS.has(w.cooked));
		if (word !== undefined) throw new Refusal(PROBLEMS.pyDir(word.cooked));
	}
}

function expandStrict(source: string, segments: readonly PySegment[], options: ExpandOptions, modules: Set<string>): string {
	const command = withPlaces(source, segments);
	for (const key of ["IFS", "BASH_ENV", "ENV"]) {
		if (hasOwn(options.env, key)) throw new Refusal(PROBLEMS.envVar(key));
	}
	checkText(command);
	const lexed = lex(command, true) as Lexed;
	if (segments.length > 0 || lexed.units.some((u) => isFileRun(command, u))) checkLoopDir(lexed);

	// Today's tokenizer must see the same simple commands the expander sees.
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

	const units = splitDo({ text: command }, lexed.units);
	const bound = new Set<string>();
	const c: Cx = { text: command, opts: options, units, bound, env: options.env, bodies: 0, assignWords: 0, everBound: new Set() };
	for (const u of units) {
		const raws = u.words.map((w) => rawOf(c, w));
		for (const raw of raws.slice(0, leadingAssignments(raws))) {
			bound.add((ASSIGN_WORD.exec(raw) as RegExpExecArray)[1] ?? "");
		}
		if (raws[0] === "for" && u.words[1] !== undefined) bound.add(u.words[1].cooked);
	}

	const body = renderSeq(c, 0, units.length, new Map(), { body: false, noCd: false }, "", undefined, false);
	const expanded = placePython(body + lexed.trailing, segments, options, modules);
	checkExpanded(c, expanded, options.scratch);
	return expanded;
}

/**
 * Expand top-level literal assignments and `for` loops of `command` into the
 * text the rules should judge. See the file header and plan D3.
 */
export function expandCommand(command: string, options: ExpandOptions): Program {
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
	if (!hasConstruct) return { text: command, changed: false };
	try {
		const modules = new Set<string>();
		const text = expandStrict(command, segments, options, modules);
		return { text, changed: text !== command, ...(modules.size > 0 ? { modules: [...modules] } : {}) };
	} catch (error) {
		const problem = error instanceof Refusal ? error.message : PROBLEMS.internal;
		return { text: command, changed: false, problem };
	}
}
