/** Lexes a program into units, words and redirects. */

import { escapedInDouble } from "../bash/tokenizer.ts";
import { PROBLEMS, Refusal } from "./limits.ts";

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

type QuoteContext = "plain" | "double" | "single";

interface Piece {
	start: number;
	end: number;
	ctx: QuoteContext;
}

export interface Word {
	start: number;
	end: number;
	pieces: Piece[];
	/** Quotes removed, nothing else expanded. */
	cooked: string;
}

export interface Redirect {
	start: number;
	end: number;
	kind: "out" | "dup" | "in";
	target?: Word;
}

export interface Unit {
	/** Words that are not redirect operators or targets. */
	words: Word[];
	redirs: Redirect[];
	targets: Word[];
	/** First and last-end index of the unit's tokens. */
	start: number;
	end: number;
	/** Whitespace between the previous separator and this unit. */
	gap: string;
	/** `;`, `&&`, `||`, `|`, `&`, `\n`, or "" at the end of the text. */
	sepOp: string;
	sepStart: number;
	sepEnd: number;
	/** Set by `splitDo` on the lone `do` of `do\n body`. */
	doMarker?: boolean;
	/** True when the unit that held `do` also held the first body words. */
	doBody?: boolean;
}

export interface Lexed {
	units: Unit[];
	/** Text after the last separator when no unit follows it. */
	trailing: string;
}

export interface Site {
	start: number;
	end: number;
	name: string;
}

/**
 * Lex into units (simple commands) and words with quote context. Strict mode
 * throws a Refusal on anything outside the supported subset. Lenient mode only
 * finds the units, for deciding whether the command holds a construct; it
 * returns null for an unterminated quote.
 */
export function lex(text: string, strict: boolean): Lexed | null {
	const units: Unit[] = [];
	let words: Word[] = [];
	let redirs: Redirect[] = [];
	let targets: Word[] = [];
	let tokStart = -1;
	let tokEnd = -1;
	let prevSepEnd = 0;
	let lastOp = "";
	let cur: { start: number; cooked: string; pieces: Piece[] } | null = null;
	let expect: Redirect | null = null;
	let inSingle = false;
	let inDouble = false;
	let i = 0;

	const fail = (message: string): void => {
		if (strict) throw new Refusal(message);
	};
	/** A continued line that bash joins before it reads a variable name or an operator: the halves are one token. */
	const checkJoin = (at: number): void => {
		if (/\$\{?\w*$|[|&;<>]$/.test(text.slice(0, at).replace(/(?:\\\n)+$/, ""))) fail(PROBLEMS.continuation);
	};
	const add = (ch: string, ctx: QuoteContext, idx: number): void => {
		if (cur === null) cur = { start: idx, cooked: "", pieces: [] };
		cur.cooked += ch;
		const last = cur.pieces[cur.pieces.length - 1];
		if (last !== undefined && last.ctx === ctx && last.end === idx) last.end = idx + 1;
		else cur.pieces.push({ start: idx, end: idx + 1, ctx });
	};
	const open = (idx: number): void => {
		if (cur === null) cur = { start: idx, cooked: "", pieces: [] };
	};
	const endWord = (at: number): void => {
		if (cur === null) return;
		const word: Word = { start: cur.start, end: at, pieces: cur.pieces, cooked: cur.cooked };
		cur = null;
		if (tokStart < 0) tokStart = word.start;
		tokEnd = at;
		if (expect !== null) {
			expect.target = word;
			expect.end = at;
			targets.push(word);
			expect = null;
		} else {
			words.push(word);
		}
	};
	const finishUnit = (op: string, sepStart: number, sepEnd: number): void => {
		endWord(sepStart);
		if (expect !== null) {
			fail(PROBLEMS.redirectTarget);
			expect = null;
		}
		// a line that holds only blanks or a comment is not a command
		if (op === "\n" && words.length === 0 && redirs.length === 0) return;
		if (words.length === 0) {
			fail(redirs.length === 0 ? PROBLEMS.empty : PROBLEMS.onlyRedirect);
		} else {
			units.push({
				words,
				redirs,
				targets,
				start: tokStart,
				end: tokEnd,
				gap: text.slice(prevSepEnd, tokStart),
				sepOp: op,
				sepStart,
				sepEnd,
			});
		}
		words = [];
		redirs = [];
		targets = [];
		tokStart = -1;
		tokEnd = -1;
		prevSepEnd = sepEnd;
		lastOp = op;
	};
	const redirectFrom = (opStart: number): void => {
		// `i` is on the first `>`
		i++;
		if (text[i] === ">") i++;
		const redir: Redirect = { start: opStart, end: i, kind: "out" };
		if (text[i] === "&") {
			i++;
			if (text[i] === "-") {
				i++;
			} else {
				const digits = i;
				while (i < text.length && /[0-9]/.test(text[i] ?? "")) i++;
				if (i === digits || (i < text.length && !" \t\n;&|<>".includes(text[i] as string))) fail(PROBLEMS.redirectDup);
			}
			redir.kind = "dup";
			redir.end = i;
		} else {
			expect = redir;
		}
		redirs.push(redir);
		if (tokStart < 0) tokStart = opStart;
		tokEnd = i;
	};

	while (i < text.length) {
		const ch = text[i] ?? "";
		if (inSingle) {
			if (ch === "'") inSingle = false;
			else add(ch, "single", i);
			i++;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && escapedInDouble(text[i + 1])) {
				// an escaped character is literal: never a variable, so it counts as single-quoted
				if (text[i + 1] === "\n") checkJoin(i);
				else add(text[i + 1] ?? "", "single", i + 1);
				i += 2;
				continue;
			}
			if (ch === '"') inDouble = false;
			else add(ch, "double", i);
			i++;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= text.length) fail(PROBLEMS.backslash);
			else if (text[i + 1] === "\n") checkJoin(i);
			else {
				open(i);
				add(text[i + 1] ?? "", "single", i + 1);
			}
			i += 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			open(i);
			if (ch === "'") inSingle = true;
			else inDouble = true;
			i++;
			continue;
		}
		if (ch === " " || ch === "\t") {
			endWord(i);
			i++;
			continue;
		}
		if (ch === "&" && text[i + 1] === ">") {
			endWord(i);
			const opStart = i;
			i++;
			redirectFrom(opStart);
			continue;
		}
		if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
			let op = ch;
			let opEnd = i + 1;
			const next = text[i + 1] ?? "";
			if (ch === ";" && ";&|".includes(next) && next !== "") {
				fail(PROBLEMS.separator(ch + next));
				opEnd = i + 2;
			} else if (ch === "&" && next === "&") {
				op = "&&";
				opEnd = i + 2;
			} else if (ch === "|" && next === "|") {
				op = "||";
				opEnd = i + 2;
			} else if (ch === "|" && next === "&") {
				fail(PROBLEMS.separator("|&"));
				opEnd = i + 2;
			}
			while (text[opEnd] === "\n") opEnd++;
			finishUnit(op, i, opEnd);
			i = opEnd;
			continue;
		}
		if (ch === "<") {
			const next = text[i + 1] ?? "";
			if (next !== "" && "&<>(".includes(next)) {
				fail(PROBLEMS.inputForm);
				endWord(i);
				i++;
				while (next === "<" && text[i] === "<") i++;
				continue;
			}
			if (expect !== null) {
				fail(PROBLEMS.redirectTarget);
				expect = null;
			}
			let opStart = i;
			if (
				cur !== null &&
				/^[0-9]$/.test((cur as { cooked: string }).cooked) &&
				text.slice((cur as { start: number }).start, i).length === 1
			) {
				fail(PROBLEMS.inputForm);
				opStart = (cur as { start: number }).start;
				cur = null;
			} else {
				endWord(i);
			}
			i++;
			const redir: Redirect = { start: opStart, end: i, kind: "in" };
			expect = redir;
			redirs.push(redir);
			if (tokStart < 0) tokStart = opStart;
			tokEnd = i;
			continue;
		}
		if (ch === ">") {
			let opStart = i;
			if (
				cur !== null &&
				/^[0-9]$/.test((cur as { cooked: string }).cooked) &&
				text.slice((cur as { start: number }).start, i).length === 1
			) {
				opStart = (cur as { start: number }).start;
				cur = null;
			} else {
				endWord(i);
			}
			redirectFrom(opStart);
			continue;
		}
		if (ch === "#" && cur === null) {
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}
		add(ch, "plain", i);
		i++;
	}

	if (inSingle || inDouble) {
		if (strict) throw new Refusal(PROBLEMS.quote);
		return null;
	}
	endWord(text.length);
	if (expect !== null) {
		fail(PROBLEMS.redirectTarget);
		expect = null;
	}
	let trailing = "";
	if (words.length === 0 && redirs.length === 0) {
		trailing = text.slice(prevSepEnd);
		if (strict && (lastOp === "&&" || lastOp === "||" || lastOp === "|")) throw new Refusal(PROBLEMS.dangling(lastOp));
	} else {
		finishUnit("", text.length, text.length);
	}
	return { units, trailing };
}

/** `$name` and `${name}` in unquoted or double-quoted parts of a word. */
export function sitesIn(text: string, word: Word): Site[] {
	const sites: Site[] = [];
	for (const piece of word.pieces) {
		if (piece.ctx === "single") continue;
		for (let k = piece.start; k < piece.end; k++) {
			if (text[k] !== "$") continue;
			const rest = text.slice(k + 1, piece.end);
			if (rest.startsWith("{")) {
				const m = /^\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(rest);
				if (m !== null) {
					sites.push({ start: k, end: k + 1 + m[0].length, name: m[1] ?? "" });
					k += m[0].length;
				}
				continue;
			}
			const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
			if (m !== null) {
				sites.push({ start: k, end: k + 1 + m[0].length, name: m[0] });
				k += m[0].length;
			}
		}
	}
	return sites;
}
