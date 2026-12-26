/**
 * A shell line as its commands, `$(…)` kept in place: what the checks that follow a captured value read
 * (captured.ts, held-downloads.ts). Only what is read with certainty comes back.
 */

import { lex, type Unit } from "../program/lex.ts";
import { spansOf } from "../program/substitution.ts";
import { lexLine } from "./lexer.ts";

/** A `$(…)`, from its `$` to past its `)`, as offsets in the whole line. */
export interface Sub {
	start: number;
	end: number;
	/** The character that stands for it in a word. */
	mark: string;
}

/** One command of a script, between two operators, its words with quotes removed. */
export interface Command {
	/** Offsets in the whole line. */
	start: number;
	end: number;
	/** Its output is piped into the next command. */
	piped: boolean;
	/** A descriptor other than stderr is duplicated (`>&2`). */
	duplicates: boolean;
	/** The substitutions it holds, each standing in its word as `SUB`. */
	subs: Sub[];
	words: string[];
	/** Leading `NAME=value` words, also those of `export` and friends. */
	assigned: string[];
	/** The command and its arguments. */
	run: string[];
	/** Targets of the redirections that write. */
	redirects: string[];
}

/** A substitution's place in a word: its `mark`, repeated. */
export const SUB = /([\uE000-\uF8FF])\1*/g;

export const ASSIGNS = /^([A-Za-z_]\w*)\+?=/;
const KEYWORDS = new Set(["then", "do", "else", "if", "elif", "while", "until", "!", "time", "fi", "done"]);
const DECLARERS = new Set(["export", "local", "readonly", "declare", "typeset"]);

/** A command that is only a descriptor or input redirection. */
const ONLY_REDIRECTS = /(^|[;\n|&])\s*\d*(<|>&)\s*[^\s;&|<>]*\s*($|[;\n|&])/;

/**
 * The commands of `script`, which starts at `base` in the line; `$(…)` bodies are not entered. Null for what is
 * not read with certainty: backticks, `$((…))`, heredocs, subshells, groups and anything left open.
 */
export function readCommands(script: string, base = 0): Command[] | null {
	const spans = spansOf(script, true);
	if (spans === undefined || spans.some((span) => span.arithmetic || script[span.start] === "`") || /[\uE000-\uF8FF]/.test(script))
		return null;
	// each mark is as long as what it replaces, so that offsets hold
	const subs = spans.map(({ start, end }, n) => ({ start, end, mark: String.fromCharCode(0xe000 + n) }));
	let text = script;
	for (const { start, end, mark } of subs) text = text.slice(0, start) + mark.repeat(end - start) + text.slice(end);
	// `$'a\'b'` is quoted differently from what the lexer and `spansOf` read
	if (/\$'(?:\\.|[^'\\])*\\'/.test(script)) return null;
	// `lexLine` also refuses what `lex` lets pass (an open quote, a redirection with no target, a last `\`)
	const tokens = lexLine(text);
	// no `<&`, and no command that is only a descriptor or input redirection, which `lex` drops
	if (tokens === null || text.includes("<&") || ONLY_REDIRECTS.test(text)) return null;
	const commands = lex(text, false)?.units.map((unit) => readUnit(script, text, unit, subs, base));
	if (commands === undefined || commands.some((c) => c === null)) return null;
	const all = commands as Command[];
	// every substitution and every write belongs to a command: `lex` drops one that is only a redirection,
	// and reads `>&file` and `>|` otherwise than bash does
	const writes = tokens.filter((token) => "redirect" in token).length;
	const whole = all.flatMap((c) => c.subs).length === subs.length && all.flatMap((c) => c.redirects).length === writes;
	return whole ? all : null;
}

function readUnit(script: string, text: string, unit: Unit, subs: readonly Sub[], base: number): Command | null {
	const plain = (start: number, end: number): string => script.slice(start, end);
	const grouped = [...unit.words, ...unit.targets].some(
		(word) =>
			(/^[{}]$/.test(word.cooked) && word.pieces.every((p) => p.ctx === "plain")) ||
			word.pieces.some((p) => p.ctx === "plain" && /[()]/.test(text.slice(p.start, p.end))),
	);
	if (grouped) return null;
	const words = unit.words.map((word) => word.cooked);
	let k = 0;
	while (KEYWORDS.has(words[k] ?? "")) k++;
	const assigned: string[] = [];
	if (DECLARERS.has(words[k] ?? "") && words.slice(k + 1).some((word) => ASSIGNS.test(word))) {
		for (k++; /^-[a-zA-Z]+$/.test(words[k] ?? ""); k++) if (words[k]?.includes("p")) return null;
	}
	while (ASSIGNS.test(words[k] ?? "")) assigned.push(words[k++] as string);
	const run = words.slice(k);
	if (run[0] === "rtk") run.shift();
	return {
		start: base + unit.start,
		end: base + unit.end,
		piped: unit.sepOp === "|",
		// also one inside a substitution of this command
		duplicates: /(?<!2)>&\s*\d/.test(plain(unit.start, unit.end)),
		subs: subs
			.filter(({ start }) => start >= unit.start && start < unit.end)
			.map((sub) => ({ ...sub, start: base + sub.start, end: base + sub.end })),
		words,
		assigned,
		run,
		redirects: unit.redirs.filter((r) => r.kind === "out").map((r) => r.target?.cooked ?? ""),
	};
}
