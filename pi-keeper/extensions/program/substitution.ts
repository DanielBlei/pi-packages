/**
 * `$(…)` for the expander (SUBST-1 to SUBST-4, docs/adr/0006): each one is taken out of its word and its commands
 * are put in front of the command that held it, so every rule judges them like any other:
 *
 *   echo "on $(git branch --show-current)"   ->   git branch --show-current && echo "on COMMAND_OUTPUT"
 *
 * Nobody knows what it prints, so OUTPUT may stand only where a command prints it (`checkOutput`, on the finished
 * text: a variable or a loop may have carried it on). Arithmetic on numbers, the working directory and the
 * repository root are known, and stand there as what they are.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { gitRepoRootOf } from "../bash/paths.ts";
import { lex, type Unit } from "./lex.ts";
import { PROBLEMS, Refusal, type ExpandOptions } from "./limits.ts";
import { ASSIGN_WORD, DIR_BUILTINS, KEYWORDS, keywordsBefore } from "./render.ts";

export const OUTPUT = "COMMAND_OUTPUT";
const MAX_DEPTH = 4;
const PRINTERS = new Set(["echo", "printf"]);
/** What may read printed output from a pipe: none of these takes file names or commands from its input. */
const TEXT_READERS = new Set(["head", "tail", "wc", "sort", "uniq", "grep", "cut", "tr", "cat", "jq", "column", "nl", "rev", "fold"]);
const TOPLEVEL = /^git rev-parse --show-toplevel(?: 2>\s*\/dev\/null)?$/;

export interface Span {
	start: number;
	end: number;
	/** The commands inside, or the expression of `$((…))`. */
	body: string;
	arithmetic: boolean;
}

/**
 * The top-level substitutions of `text`; undefined when its quoting is not read with confidence, and at a
 * comment unless `comments` says to read past it.
 */
export function spansOf(text: string, comments = false): Span[] | undefined {
	const spans: Span[] = [];
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\\") i++;
		else if (ch === '"') quoted = !quoted;
		else if (ch === "'" && !quoted) {
			i = text.indexOf("'", i + 1);
			if (i === -1) return undefined;
		} else if (ch === "#" && !quoted && /^[\s;&|(]?$/.test(text[i - 1] ?? "")) {
			if (!comments) return undefined;
			while (i + 1 < text.length && text[i + 1] !== "\n") i++;
		} else if (ch === "`") {
			const end = text.indexOf("`", i + 1);
			const body = text.slice(i + 1, end);
			// in backticks a backslash, and inside quotes a quote, mean something else than they do outside
			if (end === -1 || body.includes("\\") || (quoted && body.includes('"'))) return undefined;
			spans.push({ start: i, end: end + 1, body, arithmetic: false });
			i = end;
		} else if (ch === "$" && text[i + 1] === "(") {
			const close = closing(text, i + 2);
			if (close === undefined) return undefined;
			const body = text.slice(i + 2, close);
			const arithmetic = body.startsWith("(") && body.endsWith(")");
			spans.push({ start: i, end: close + 1, body: arithmetic ? body.slice(1, -1) : body, arithmetic });
			i = close;
		}
	}
	return quoted ? undefined : spans;
}

/** The index of the `)` that closes the substitution whose body starts at `from`. */
function closing(text: string, from: number): number | undefined {
	let depth = 1;
	let quoted = false;
	/** Substitutions opened inside double quotes: their own quoting starts afresh. */
	const outer: { depth: number; quoted: boolean }[] = [];
	for (let i = from; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\\") i++;
		else if (ch === "`") return undefined;
		else if (ch === '"') quoted = !quoted;
		else if (ch === "'" && !quoted) {
			i = text.indexOf("'", i + 1);
			if (i === -1) return undefined;
		} else if (ch === "$" && text[i + 1] === "(") {
			outer.push({ depth, quoted });
			depth = 1;
			quoted = false;
			i++;
		} else if (quoted) continue;
		else if (ch === "#" && /^[\s;&|(]$/.test(text[i - 1] ?? "")) return undefined;
		else if (ch === "(") depth++;
		else if (ch === ")" && --depth === 0) {
			const back = outer.pop();
			if (back === undefined) return i;
			({ depth, quoted } = back);
		}
	}
	return undefined;
}

/** What `+ - *` on plain numbers gives, when it can stand as a word that is no option; undefined for anything else. */
function sum(expression: string): string | undefined {
	const tokens = expression.match(/\d+|[-+*()]|\S/g) ?? [];
	let at = 0;
	const factor = (): number => {
		const token = tokens[at++] ?? "";
		if (token === "(") {
			const value = terms();
			return tokens[at++] === ")" ? value : Number.NaN;
		}
		// a leading zero is octal
		return /^(?:0|[1-9]\d*)$/.test(token) ? Number(token) : Number.NaN;
	};
	const product = (): number => {
		let value = factor();
		while (tokens[at] === "*") {
			at++;
			value *= factor();
		}
		return value;
	};
	function terms(): number {
		let value = product();
		while (tokens[at] === "+" || tokens[at] === "-") value += tokens[at++] === "+" ? product() : -product();
		return value;
	}
	const value = terms();
	return at === tokens.length && Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined;
}

/** The root git prints in `cwd`, when nothing points it at another one. */
function toplevel({ cwd, env }: ExpandOptions): string | undefined {
	if (Object.keys(env).some((key) => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|CEILING|DISCOVERY|CONFIG)/.test(key) && env[key] !== undefined))
		return undefined;
	const root = gitRepoRootOf(cwd);
	if (root === undefined || !/^[\w@%+=:,./-]+$/.test(root)) return undefined;
	const git = join(root, ".git");
	try {
		if (
			statSync(git).isDirectory() &&
			(!existsSync(join(git, "HEAD")) || /worktree|bare\s*=\s*true/i.test(readFileSync(join(git, "config"), "utf8")))
		)
			return undefined;
	} catch {
		return undefined;
	}
	return root;
}

/** The commands of a substitution as text that may stand in front of another command; undefined for what acts on the shell it runs in. */
function hoistable(body: string): string | undefined {
	const text = body.trim().replace(/;$/, "").trimEnd();
	if (text === "" || text.includes("\n")) return undefined;
	const lexed = lex(text, false);
	if (lexed === null || lexed.units.length === 0 || lexed.trailing.trim() !== "") return undefined;
	const plain = lexed.units.every((u) => {
		const root = u.words[0]?.cooked ?? "";
		return !DIR_BUILTINS.has(root) && !KEYWORDS.has(root) && !ASSIGN_WORD.test(root) && u.sepOp !== "&";
	});
	return plain ? text : undefined;
}

/** `command` without its substitutions; undefined when it has none, or one that can't be taken out (it is then judged as typed). */
export function foldSubstitutions(command: string, options: ExpandOptions, depth = 0): string | undefined {
	if (!/\$\(|`/.test(command) || command.includes("<<") || command.includes(OUTPUT) || depth > MAX_DEPTH) return undefined;
	const spans = spansOf(command);
	if (spans === undefined || spans.length === 0) return undefined;

	let text = "";
	let at = 0;
	const placed: { at: number; body: string }[] = [];
	for (const { start, end, body, arithmetic } of spans) {
		text += command.slice(at, start);
		at = end;
		if (arithmetic) {
			// a name in there may hold an expression that runs a command
			if (!/^[\d\s()+*/%<>=!&|?:-]*$/.test(body) || /\+\+|--/.test(body)) return undefined;
			text += sum(body) ?? OUTPUT;
		} else {
			placed.push({ at: text.length, body });
			text += OUTPUT;
		}
	}
	text += command.slice(at);

	const lexed = lex(text, false);
	if (lexed === null) return undefined;
	const loops = lexed.units.some((u) => u.words.some((w) => w.cooked === "for" || w.cooked === "while"));
	const edits: { start: number; end: number; text: string }[] = [];
	for (const [index, unit] of lexed.units.entries()) {
		const inside = placed.filter((p) => p.at >= unit.start && p.at < unit.end);
		if (inside.length === 0) continue;
		// `do echo …`: the body starts after the keyword
		const first = unit.words[keywordsBefore(unit)];
		if (first === undefined) return undefined;
		const moved = lexed.units.some((u, k) => k !== index && (k < index || loops) && u.words.some((w) => DIR_BUILTINS.has(w.cooked)));
		const before: string[] = [];
		for (const { at: from, body } of inside) {
			placed.splice(
				placed.findIndex((p) => p.at === from),
				1,
			);
			const known = body.trim() === "pwd" ? "${PWD}" : TOPLEVEL.test(body.trim()) && !moved ? toplevel(options) : undefined;
			if (known !== undefined) {
				edits.push({ start: from, end: from + OUTPUT.length, text: known });
				continue;
			}
			const inner = /\$\(|`/.test(body) ? foldSubstitutions(body, options, depth + 1) : body;
			const ready = inner === undefined ? undefined : hoistable(inner);
			if (ready === undefined) return undefined;
			before.push(ready);
		}
		if (before.length > 0) {
			// an assignment is followed only after `;`
			const join = ASSIGN_WORD.test(first.cooked) ? "; " : " && ";
			edits.push({ start: first.start, end: first.start, text: before.map((b) => b + join).join("") });
		}
	}
	// one that stands in no command (a trailing comment)
	if (placed.length > 0) return undefined;
	for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end))
		text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
	return text;
}

function printsOutput(units: readonly Unit[], k: number): boolean {
	const unit = units[k] as Unit;
	const [root, format] = unit.words;
	if (root === undefined || !PRINTERS.has(root.cooked)) return false;
	// `printf -v name` sets a variable, and the option may be what was printed
	if (root.cooked === "printf" && (format === undefined || format.cooked.includes(OUTPUT) || format.cooked.startsWith("-"))) return false;
	if (unit.redirs.some((r) => r.kind === "in" || (r.kind === "out" && r.target?.cooked !== "/dev/null"))) return false;
	return pipedIntoReaders(units, k);
}

/** True when every stage after `units[k]` in its pipe only reads text. */
export function pipedIntoReaders(units: readonly Unit[], k: number): boolean {
	for (let j = k; units[j]?.sepOp === "|"; j++) {
		const next = units[j + 1];
		if (next === undefined || !TEXT_READERS.has(next.words[0]?.cooked ?? "")) return false;
		if (next.words.some((w) => /^--files0/.test(w.cooked)) || next.redirs.some((r) => r.kind === "out" && r.target?.cooked !== "/dev/null"))
			return false;
	}
	return true;
}

/** The first command of `text` that does more than print, or undefined. */
export function otherThanPrinting(text: string): string | undefined {
	const units = lex(text, true)?.units ?? [];
	// a stage after `|` is checked with the command that feeds it
	const k = units.findIndex((_, n) => units[n - 1]?.sepOp !== "|" && !printsOutput(units, n));
	return k === -1 ? undefined : basename(units[k]?.words[0]?.cooked ?? "");
}

/** Output in a script's source could be any code, so none may get there. */
export function checkScripts(scripts: readonly string[]): void {
	if (scripts.some((script) => script.includes(OUTPUT))) throw new Refusal(PROBLEMS.output("python3"));
}

/** Refuses an expanded text in which output nobody knows is more than printed. */
export function checkOutput(expanded: string): void {
	if (!expanded.includes(OUTPUT)) return;
	const lexed = lex(expanded, true);
	for (const [k, unit] of (lexed?.units ?? []).entries()) {
		if (![...unit.words, ...unit.targets].some((w) => w.cooked.includes(OUTPUT))) continue;
		// an assignment alone does nothing with it; each use of the name holds the output itself
		if (unit.words.length === 1 && ASSIGN_WORD.test(unit.words[0]?.cooked ?? "") && unit.redirs.length === 0) continue;
		if (!printsOutput(lexed?.units ?? [], k)) throw new Refusal(PROBLEMS.output(basename(unit.words[0]?.cooked ?? "")));
	}
}
