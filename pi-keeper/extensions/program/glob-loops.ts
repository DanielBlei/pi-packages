import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { tokenize } from "../bash/tokenizer.ts";
import { MAX_COMMAND_LENGTH, isInsideScratch, isKeeperTempPath, type Scratch } from "../bash/paths.ts";
import { isReadOnlyCommand } from "../bash/verdict.ts";
import { MAX_GLOB_WORDS, MAX_LOOP_BODIES, MAX_LOOP_WORDS, MAX_ROOMY_BODIES, OversizeRefusal, PROBLEMS, Refusal } from "./limits.ts";
import { renderIf, renderWhileRead } from "./blocks.ts";
import { lex, sitesIn, type Lexed, type Redirect, type Unit, type Word } from "./lex.ts";
import {
	ASSIGN_NEXT_OPS,
	ASSIGN_PREV_OPS,
	ASSIGN_WORD,
	DIR_BUILTINS,
	KEYWORDS,
	LOOP_LIMIT_OPS_BEFORE,
	LOOP_NEXT_OPS,
	ROOT_BUILTINS,
	checkName,
	checkText,
	firstKind,
	leadingAssignments,
	literalOf,
	matchingDone,
	rawOf,
	renderSpan,
	renderUnit,
	renderWord,
	type Cx,
	type Mode,
} from "./render.ts";

/** Renders units [from, to) with `bindings`: loops are unrolled, standalone assignments become bindings and vanish, everything else is substituted. Throws a Refusal on any doubt. */
export function renderSeq(
	c: Cx,
	from: number,
	to: number,
	bindings: Map<string, string>,
	mode: Mode,
	firstPrevOp: string,
	forcedGap: string | undefined,
	dropLast: boolean,
): string {
	let out = "";
	let carry: string | null = null as string | null;
	let first = true;
	let k = from;
	while (k < to) {
		const u = c.units[k] as Unit;
		const prevOp = k === from ? firstPrevOp : (c.units[k - 1] as Unit).sepOp;
		let gap: string = carry ?? u.gap;
		carry = null;
		if (first && forcedGap !== undefined) gap = forcedGap;
		const head = u.words[0] as Word;
		const headCooked = head.cooked;

		const kind = firstKind(c, u);
		if (kind === "for" || kind === "if" || kind === "while") {
			const loop =
				kind === "for"
					? renderLoop(c, k, to, bindings, mode, prevOp, dropLast)
					: (kind === "if" ? renderIf : renderWhileRead)(c, k, to, bindings, mode, prevOp, dropLast, renderSeq);
			out += gap + loop.text;
			k = loop.next;
			first = false;
			continue;
		}
		if (KEYWORDS.has(headCooked)) throw new Refusal(PROBLEMS.keyword(headCooked));
		if (/^[A-Za-z_][A-Za-z0-9_]*\[/.test(rawOf(c, head))) throw new Refusal(PROBLEMS.array);

		const raws = u.words.map((w) => rawOf(c, w));
		const assigns = leadingAssignments(raws);
		if (assigns > 0 && assigns === u.words.length) {
			// a standalone assignment
			if (mode.body) throw new Refusal(mode.branch ? PROBLEMS.branchAssign : PROBLEMS.bodyAssign);
			if (assigns > 1 || u.redirs.length > 0) throw new Refusal(PROBLEMS.assignMany);
			const m = ASSIGN_WORD.exec(raws[0] ?? "") as RegExpExecArray;
			const name = m[1] ?? "";
			if (m[2] === "+=") throw new Refusal(PROBLEMS.plusEquals(name));
			checkName(c, name);
			const value = literalOf((raws[0] ?? "").slice(m[0].length));
			if (value === null) throw new Refusal(PROBLEMS.value(name));
			if (!ASSIGN_PREV_OPS.has(prevOp)) throw new Refusal(PROBLEMS.position(name, prevOp));
			if (!ASSIGN_NEXT_OPS.has(u.sepOp)) throw new Refusal(PROBLEMS.follow(name, u.sepOp));
			if (c.everBound.has(name) || bindings.has(name)) throw new Refusal(PROBLEMS.rebind(name));
			c.everBound.add(name);
			bindings.set(name, value);
			carry = gap; // the unit and its separator vanish
			k++;
			continue;
		}
		if (assigns > 0 && mode.body) throw new Refusal(mode.branch ? PROBLEMS.branchAssign : PROBLEMS.bodyAssign);

		const text = renderUnit(c, u, u.start, bindings, mode, prevOp);
		const closing = dropLast && k === to - 1 ? "" : c.text.slice(u.end, u.sepEnd);
		out += gap + text + closing;
		first = false;
		k++;
	}
	return out;
}

/** A word of a loop's list: its value, or a glob to expand. */
type LoopItem = { value: string } | { pattern: string };

function globValues(c: Cx, items: readonly LoopItem[], name: string, k: number, doneIdx: number, nested: boolean): string[] {
	const spaceOk = usesAreDoubleQuoted(c, name, k + 2, doneIdx);
	const values: string[] = [];
	let checked = false;
	for (const item of items) {
		if ("value" in item) {
			values.push(item.value);
			continue;
		}
		checkGlobPattern(item.pattern);
		if (!checked) {
			checkGlobContext(c, k, doneIdx, nested);
			checked = true;
		}
		values.push(...expandGlobWord(c, item.pattern, spaceOk));
	}
	if (values.length > (c.opts.roomy === true ? MAX_ROOMY_BODIES : MAX_GLOB_WORDS))
		throw new OversizeRefusal(PROBLEMS.globMany(values.length));
	return values;
}

/** Unrolls the `for` at unit `k` into one body copy per value; `next` is the unit after its `done`. */
function renderLoop(
	c: Cx,
	k: number,
	to: number,
	bindings: Map<string, string>,
	mode: Mode,
	prevOp: string,
	dropLast: boolean,
): { text: string; next: number } {
	const units = c.units;
	const h = units[k] as Unit;
	if (!LOOP_LIMIT_OPS_BEFORE.has(prevOp)) throw new Refusal(PROBLEMS.loopPosition(prevOp));
	const nameWord = h.words[1];
	const inWord = h.words[2];
	if (
		h.redirs.length > 0 ||
		nameWord === undefined ||
		inWord === undefined ||
		rawOf(c, nameWord) !== nameWord.cooked ||
		rawOf(c, inWord) !== "in" ||
		(h.sepOp !== ";" && h.sepOp !== "\n")
	) {
		throw new Refusal(PROBLEMS.loopSyntax);
	}
	const name = nameWord.cooked;
	checkName(c, name);
	if (bindings.has(name)) throw new Refusal(PROBLEMS.rebind(name));
	const wordList = h.words.slice(3);
	if (wordList.length === 0) throw new Refusal(PROBLEMS.loopEmpty);
	const hasGlob = wordList.some((w) => isGlobWord(c, w));
	if (hasGlob && c.opts.globs !== true) throw new Refusal(PROBLEMS.globNeedsGrant);
	if (!hasGlob && wordList.length > (c.opts.roomy === true ? MAX_ROOMY_BODIES : MAX_LOOP_WORDS))
		throw new OversizeRefusal(PROBLEMS.loopMany(wordList.length));
	// a glob word stays as its pattern until the loop's extent is known
	const items = wordList.map((w): LoopItem => {
		if (isGlobWord(c, w)) return { pattern: renderWord(c, w, bindings) };
		const value = literalOf(renderWord(c, w, bindings));
		if (value === null) throw new Refusal(PROBLEMS.loopWord);
		return { value };
	});

	const marker = k + 1 < to ? (units[k + 1] as Unit) : undefined;
	if (marker === undefined || firstKind(c, marker) !== "do") throw new Refusal(PROBLEMS.loopSyntax);
	if (marker.glued !== true && marker.sepOp !== "\n") throw new Refusal(PROBLEMS.loopSyntax);

	const doneIdx = matchingDone(c, k + 2, to);
	if (doneIdx < 0 || doneIdx === k + 2) throw new Refusal(PROBLEMS.loopSyntax);
	const lastBody = units[doneIdx - 1] as Unit;
	if (lastBody.sepOp !== ";" && lastBody.sepOp !== "\n") throw new Refusal(PROBLEMS.loopSyntax);

	const d = units[doneIdx] as Unit;
	const doneWord = d.words[0] as Word;
	if (d.words.length !== 1 || d.start !== doneWord.start || d.redirs.some((r) => r.kind === "in")) throw new Refusal(PROBLEMS.loopTrailer);
	let group = "";
	if (d.redirs.length > 0) {
		const sites = d.targets.flatMap((w) => sitesIn(c.text, w));
		const from = (d.redirs[0] as Redirect).start;
		group = ` ${renderSpan(c, from, d.end, sites, bindings)}`;
	}
	const piped = d.sepOp === "|";
	if (piped) {
		// plain stages: every stage but the last ends at `|`, the last at a list separator
		for (let j = doneIdx + 1; ; j++) {
			const stage = j < to ? (units[j] as Unit) : undefined;
			if (stage === undefined || firstKind(c, stage) === "done") throw new Refusal(PROBLEMS.loopTrailer);
			if (stage.sepOp === "|") continue;
			if (!LOOP_NEXT_OPS.has(stage.sepOp)) throw new Refusal(PROBLEMS.loopPipeTail);
			break;
		}
	} else if (!LOOP_NEXT_OPS.has(d.sepOp)) {
		throw new Refusal(PROBLEMS.loopAfter(d.sepOp));
	}

	const values = hasGlob ? globValues(c, items, name, k, doneIdx, mode.body) : items.map((item) => (item as { value: string }).value);

	const bodyMode: Mode = { ...mode, body: true, noCd: piped ? "piped" : mode.noCd };
	const copies: string[] = [];
	for (const value of values) {
		if (++c.bodies > (c.opts.roomy === true ? MAX_ROOMY_BODIES : MAX_LOOP_BODIES)) throw new OversizeRefusal(PROBLEMS.loopBodies);
		const inner = new Map(bindings);
		inner.set(name, value);
		copies.push(renderSeq(c, k + 2, doneIdx, inner, bodyMode, ";", "", true));
	}
	c.everBound.add(name);
	const closing = dropLast && doneIdx === to - 1 ? "" : c.text.slice(d.end, d.sepEnd);
	return { text: copies.join("; ") + group + closing, next: doneIdx + 1 };
}

/** An unquoted `*`, `?` or `[` in a loop word. */
function isGlobWord(c: { text: string }, w: Word): boolean {
	return w.pieces.some((p) => p.ctx === "plain" && /[*?[]/.test(c.text.slice(p.start, p.end)));
}

const GLOB_WORD_CHARS = /^[A-Za-z0-9_\-./+@:*?[\]!^]+$/;

/** Shape checks of a rendered glob word, before anything is read. */
function checkGlobPattern(pattern: string): void {
	if (!GLOB_WORD_CHARS.test(pattern) || !/[*?[]/.test(pattern)) throw new Refusal(PROBLEMS.globWord);
	const slash = pattern.lastIndexOf("/");
	if (/[*?[]/.test(pattern.slice(0, slash + 1))) throw new Refusal(PROBLEMS.globDir);
	if (pattern.includes("**")) throw new Refusal(PROBLEMS.globStar);
	if (/\[[:=.]/.test(pattern)) throw new Refusal(PROBLEMS.globClass);
}

/** Regular expression of one glob path segment (bash, C locale), or null when it has no wildcard. */
function segmentRegExp(segment: string): RegExp | null {
	let source = "";
	let wild = false;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i] as string;
		if (ch === "*") {
			source += ".*";
			wild = true;
		} else if (ch === "?") {
			source += ".";
			wild = true;
		} else if (ch === "[") {
			let j = i + 1;
			let negate = false;
			if (segment[j] === "!" || segment[j] === "^") {
				negate = true;
				j++;
			}
			const first = j;
			if (segment[j] === "]") j++;
			while (j < segment.length && segment[j] !== "]") j++;
			if (j >= segment.length) {
				source += "\\[";
				continue;
			}
			const set = segment.slice(first, j).replace(/[\\\]^[]/g, (m) => "\\" + m);
			source += "[" + (negate ? "^" : "") + set + "]";
			wild = true;
			i = j;
		} else {
			source += ch.replace(/[.+\-:@!^\]]/g, (m) => "\\" + m);
		}
	}
	if (!wild) return null;
	try {
		return new RegExp("^" + source + "$");
	} catch {
		throw new Refusal(PROBLEMS.globWord);
	}
}

/** Bash order in the C locale: by byte. The names are ASCII, so by code unit. */
function byteOrder(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** True when every use of `name` in the loop body is inside double quotes. */
function usesAreDoubleQuoted(c: Cx, name: string, from: number, to: number): boolean {
	for (let j = from; j < to; j++) {
		const u = c.units[j] as Unit;
		for (const w of [...u.words, ...u.targets]) {
			for (const site of sitesIn(c.text, w)) {
				if (site.name !== name) continue;
				const piece = w.pieces.find((p) => site.start >= p.start && site.start < p.end);
				if (piece?.ctx !== "double") return false;
			}
		}
	}
	return true;
}

/** The text of a unit as the read-only check should see it: structure and input redirects left out. */
function judgedText(c: Cx, u: Unit): string | null {
	if (u.marker === true || u.words.length === 0) return null;
	const kind = firstKind(c, u);
	if (kind === "for" || kind === "while") return null;
	if (kind === "done" || kind === "fi")
		return u.redirs.length === 0 ? null : "true " + c.text.slice((u.redirs[0] as Redirect).start, u.end);
	const raws = u.words.map((w) => rawOf(c, w));
	if (leadingAssignments(raws) === raws.length) return null;
	const input = u.redirs.find((r) => r.kind === "in");
	if (input === undefined) return c.text.slice(u.start, u.end);
	return (c.text.slice(u.start, input.start) + c.text.slice(input.end, u.end)).trim();
}

/**
 * A glob is read once, here, so nothing that runs earlier may change which
 * files it names: no `cd`, and nothing that is not read-only (scratch writes
 * count). Inside another loop the later copies run after the other units
 * too, so every unit outside this loop counts.
 */
function checkGlobContext(c: Cx, k: number, doneIdx: number, nested: boolean): void {
	for (let j = 0; j < c.units.length; j++) {
		if (j >= k && j <= doneIdx) continue;
		if (!nested && j > k) break;
		const u = c.units[j] as Unit;
		const text = judgedText(c, u);
		if (text === null) continue;
		const raws = u.words.map((w) => rawOf(c, w));
		const root = u.words[leadingAssignments(raws)];
		if (root !== undefined && (DIR_BUILTINS.has(root.cooked) || rawOf(c, root).includes("$")))
			throw new Refusal(PROBLEMS.globCd(root.cooked));
		if (!isReadOnlyCommand(text, c.opts.cwd)) throw new Refusal(PROBLEMS.globWrite(text));
	}
}

/** The matches of one loop word, as bash lists them, each checked as a literal word. */
function expandGlobWord(c: Cx, pattern: string, spaceOk: boolean): string[] {
	const slash = pattern.lastIndexOf("/");
	const dir = pattern.slice(0, slash + 1);
	const segment = pattern.slice(slash + 1);
	const dirPath = resolve(c.opts.cwd, dir === "" ? "." : dir);
	if ((c.opts.scratch !== undefined && isInsideScratch(dirPath, c.opts.scratch)) || isKeeperTempPath(dirPath))
		throw new Refusal(PROBLEMS.globScratch);
	const regexp = segmentRegExp(segment);
	if (regexp === null) throw new Refusal(PROBLEMS.globWord);
	if (segment.startsWith(".") && (regexp.test(".") || regexp.test(".."))) throw new Refusal(PROBLEMS.globWord);
	let names: string[];
	try {
		names = readdirSync(dirPath);
	} catch {
		names = [];
	}
	const matches = names
		.filter((name) => (!name.startsWith(".") || segment.startsWith(".")) && regexp.test(name))
		.map((name) => dir + name)
		.sort(byteOrder);
	if (matches.length === 0) throw new Refusal(PROBLEMS.globNone(pattern));
	const allowed = spaceOk ? /^[A-Za-z0-9_\-./+@: ]+$/ : /^[A-Za-z0-9_\-./+@:]+$/;
	for (const match of matches) {
		if (match.startsWith("-")) throw new Refusal(PROBLEMS.globDash(match));
		if (!allowed.test(match)) throw new Refusal(PROBLEMS.globChars(match));
	}
	return matches;
}

/** Keywords that a command may follow in the same unit. */
const LEADING_WORDS = new Set(["do", "if", "then", "elif", "else"]);

/** Split `do cmd`, `if cmd`, … into the keyword as a marker and the command after it. */
export function splitKeywords(c: { text: string }, units: readonly Unit[]): Unit[] {
	return units.flatMap((unit) => {
		const out: Unit[] = [];
		let u = unit;
		for (;;) {
			const w = u.words[0];
			if (w === undefined || !LEADING_WORDS.has(rawOf(c, w)) || u.start !== w.start) return [...out, u];
			const rest = u.words.slice(1);
			const tokenStarts = [...rest.map((x) => x.start), ...u.redirs.map((r) => r.start)];
			if (tokenStarts.length === 0) return [...out, { ...u, marker: true, glued: false }];
			out.push({
				...u,
				words: [w],
				redirs: [],
				targets: [],
				end: w.end,
				sepOp: rawOf(c, w),
				sepStart: w.end,
				sepEnd: w.end,
				marker: true,
				glued: true,
			});
			u = { ...u, words: rest, gap: "", start: Math.min(...tokenStarts) };
		}
	});
}

/** `text` without its output redirects, for the tokenizer check of a hazard-only expansion. */
function withoutRedirects(text: string, units: readonly Unit[]): string {
	let out = text;
	for (const redirect of units
		.flatMap((u) => u.redirs)
		.filter((r) => r.kind === "out" && r.target !== undefined)
		.sort((a, b) => b.start - a.start)) {
		out = out.slice(0, redirect.start) + out.slice(redirect.end);
	}
	return out;
}

/** Checks of the expanded text `P`, on its own lexing: no bound variable left, no new assignment, and `tokenize` splits it the same way. */
export function checkExpanded(c: Cx, expanded: string, scratch: Scratch | undefined): void {
	if (expanded.length > MAX_COMMAND_LENGTH) throw new Refusal(PROBLEMS.tooLong);
	checkText(expanded);
	const lexed = lex(expanded, true) as Lexed;
	let assignWords = 0;
	for (const u of lexed.units) {
		const raws = u.words.map((w) => expanded.slice(w.start, w.end));
		const assigns = leadingAssignments(raws);
		assignWords += assigns;
		const root = u.words[assigns];
		if (root !== undefined) {
			const word = root.cooked;
			if (KEYWORDS.has(word)) throw new Refusal(PROBLEMS.keyword(word));
			if (ROOT_BUILTINS.has(word)) throw new Refusal(PROBLEMS.rootBuiltin(word));
			if (word === "printf" && u.words.slice(assigns + 1).some((w) => w.cooked.startsWith("-v"))) {
				throw new Refusal(PROBLEMS.printfV);
			}
		}
		for (const w of [...u.words, ...u.targets]) {
			for (const site of sitesIn(expanded, w)) {
				if (c.bound.has(site.name)) throw new Refusal(PROBLEMS.leftover(site.name));
			}
		}
	}
	if (assignWords !== c.assignWords) throw new Refusal(PROBLEMS.newAssignment);

	const tokens = tokenize(c.opts.hazard === true ? withoutRedirects(expanded, lexed.units) : expanded, scratch);
	if (tokens === null) throw new Refusal(PROBLEMS.notParsed(expanded));
	if (tokens.length !== lexed.units.length) throw new Refusal(PROBLEMS.mismatch);
	tokens.forEach((segment, n) => {
		const mine = (lexed.units[n] as Unit).words.map((w) => w.cooked);
		if (segment.argv.length !== mine.length || segment.argv.some((arg, m) => arg !== mine[m])) {
			throw new Refusal(PROBLEMS.mismatch);
		}
	});
}
