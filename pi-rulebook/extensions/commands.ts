/**
 * Which commands a shell line runs (docs/adr/0002-rules-and-evidence.md, RB-36), for rules that read commands. Evidence
 * asks whether one command decided the line's exit code and gives up in doubt (evidence.ts); this asks what may run at
 * all, so it looks into substitutions, subshells, heredocs fed to a shell and `bash -c`. Pi-free, like rulebook.ts.
 */

import { basename } from "node:path";
import { launchedCommand, lexLine } from "./shell-line.ts";

const SHELL = /^(?:ba|z|da|k)?sh$/;
/** The end of a command that reads its script from the heredoc that follows. */
const SHELL_READS = /(?:^|[\s;&|(/])(?:ba|z|da|k)?sh(?:\s+-\S+)*\s*$/;
const MAX_DEPTH = 4;

/** Quoted characters `lexLine` would take for syntax travel as these and come back in its words. */
const HIDDEN: Readonly<Record<string, string>> = { $: "\ue000", "`": "\ue001", "<": "\ue002", ">": "\ue003" };
const SHOWN = new Map(Object.entries(HIDDEN).map(([shown, hidden]) => [hidden, shown]));
const hide = (text: string): string => text.replace(/[$`<>]/g, (ch) => HIDDEN[ch]);
const show = (text: string): string => text.replace(/[\ue000-\ue003]/g, (ch) => SHOWN.get(ch) ?? ch);

/** Where the arithmetic `((…))` that opens at `from` ends; -1 when it is a subshell in a subshell. */
function arithmeticEnd(line: string, from: number): number {
	let depth = 0;
	for (let at = from; at < line.length; at++) {
		if (line[at] === "\\") at++;
		else if (line[at] === "(") depth++;
		else if (line[at] === ")" && --depth === 1) return line[at + 1] === ")" ? at + 2 : -1;
	}
	return -1;
}

/**
 * The line and every script inside it (substitutions, heredocs a shell reads), each in a form `lexLine` reads.
 * Undefined when the quotes or parentheses do not close; an inner part that cannot be read goes to `unread`.
 * `expanded`: the line is no script but text the shell expands, so only its substitutions are.
 */
function scripts(line: string, unread: string[], expanded = false): string[] | undefined {
	const found: string[] = [];
	let at = 0;
	let closed = true;

	/** Reads up to `end` (or the end of the line) and keeps what it read as one script. */
	const script = (end: ")" | "`" | undefined): void => {
		let out = "";
		const text = expanded && end === undefined;
		let quoted = text;
		let depth = 0;
		const heredocs: Array<{ word: string; tabs: boolean; shell: boolean; literal: boolean }> = [];
		const nested = (part: string, onlyExpanded: boolean): void => {
			const read = scripts(part, unread, onlyExpanded);
			if (read === undefined) unread.push(onlyExpanded ? part.slice(part.search(/\$\(|`/)) : part);
			else found.push(...read);
		};
		const inner = (skip: number, close: ")" | "`"): void => {
			at += skip;
			script(close);
			out += "_";
		};
		while (at < line.length) {
			const ch = line[at];
			if (ch === "\\") {
				const next = line[at + 1] ?? "";
				out += next in HIDDEN ? HIDDEN[next] : ch + next;
				at += 2;
			} else if (ch === '"' && !text) {
				quoted = !quoted;
				out += ch;
				at++;
			} else if (
				(line.startsWith("$((", at) || (!quoted && line.startsWith("((", at))) &&
				arithmeticEnd(line, line.indexOf("(", at)) !== -1
			) {
				const from = line.indexOf("(", at);
				at = arithmeticEnd(line, from);
				nested(line.slice(from + 2, at - 2), true);
				out += "_";
			} else if (line.startsWith("$(", at)) inner(2, ")");
			else if (ch === "`") {
				if (end === "`") {
					at++;
					found.push(out);
					return;
				}
				inner(1, "`");
			} else if (quoted) {
				out += hide(ch);
				at++;
			} else if (ch === "'") {
				const close = line.indexOf("'", at + 1);
				if (close === -1) break;
				out += hide(line.slice(at, close + 1));
				at = close + 1;
			} else if (ch === "#" && /(?:^|[\s;&|(])$/.test(out)) {
				while (at < line.length && line[at] !== "\n") at++;
			} else if (line.startsWith("<(", at) || line.startsWith(">(", at)) inner(2, ")");
			else if (line.startsWith("<<<", at)) {
				out += " < ";
				at += 3;
			} else if (line.startsWith("<<", at)) {
				const head = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|()<>'"]+))/.exec(line.slice(at));
				if (head === null) break;
				heredocs.push({
					word: head[2] ?? head[3] ?? head[4],
					tabs: head[1] === "-",
					shell: SHELL_READS.test(out),
					literal: /['"\\]/.test(head[0]),
				});
				at += head[0].length;
			} else if (ch === "\n" && heredocs.length > 0) {
				at++;
				for (const { word, tabs, shell, literal } of heredocs.splice(0)) {
					const body: string[] = [];
					while (at < line.length) {
						const next = line.indexOf("\n", at);
						const row = line.slice(at, next === -1 ? line.length : next);
						at = next === -1 ? line.length : next + 1;
						if ((tabs ? row.replace(/^\t+/, "") : row) === word) break;
						body.push(row);
					}
					if (shell || !literal) nested(body.join("\n"), !shell);
				}
				out += "\n";
			} else if (ch === ")" && end === ")" && depth === 0) {
				at++;
				found.push(out);
				return;
			} else {
				if (ch === "(") depth++;
				if (ch === ")") depth--;
				out += ch;
				at++;
			}
		}
		// ran out of line, or stopped at a quote that does not close
		if ((quoted && !text) || end !== undefined || at < line.length) closed = false;
		at = line.length;
		if (!text) found.push(out);
	};

	script(undefined);
	return closed ? found : undefined;
}

/** sudo's and doas's options that take the next word. */
const SUDO_VALUES = new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "--user", "--group"]);
/** Git's own options that take the next word, before the subcommand. */
const GIT_VALUES = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

const afterOptions = (words: readonly string[], values: ReadonlySet<string>): string[] => {
	let at = 1;
	while (at < words.length && words[at].startsWith("-")) at += values.has(words[at]) ? 2 : 1;
	return words.slice(at);
};

/** The command itself: launchers, `sudo`, `!`, its folder and git's own options removed. */
function bare(argv: readonly string[]): string[] {
	let words = launchedCommand(argv);
	while (words[0] === "!" || words[0] === "sudo" || words[0] === "doas")
		words = launchedCommand(words[0] === "!" ? words.slice(1) : afterOptions(words, SUDO_VALUES));
	if (words.length === 0) return words;
	const name = basename(words[0]);
	return name === "git" ? [name, ...afterOptions(words, GIT_VALUES)] : [name, ...words.slice(1)];
}

export interface Command {
	readonly text: string;
	/** `text` without its arguments of several words: a commit message says nothing about what the command does. */
	readonly outline: string;
}
const commandOf = (words: readonly string[]): Command => ({
	text: words.join(" "),
	outline: words.map((word) => (/\s/.test(word) ? "_" : word)).join(" "),
});

/** One command as written and as its bare self, and what it hands to another shell. */
function forms(words: readonly string[], depth: number): Command[] {
	const command = bare(words);
	const option = SHELL.test(command[0] ?? "") ? command.findIndex((word, at) => at > 0 && /^-[a-z]*c$/.test(word)) : -1;
	const handed = option !== -1 ? command[option + 1] : command[0] === "eval" ? command.slice(1).join(" ") : undefined;
	return [commandOf(words), commandOf(command), ...(handed === undefined || depth >= MAX_DEPTH ? [] : commandsIn(handed, depth + 1))];
}

/** Every command `line` may run, quotes removed. A line that cannot be read is split loosely, its quoted text left out. */
export function commandsIn(line: string, depth = 0): Command[] {
	const found: Command[] = [];
	const loose = (text: string): void => {
		for (const part of text.replace(/'[^']*'|"[^"]*"/g, "_").split(/[\n;&|()`]|\$\(/))
			found.push(...forms(part.split(/\s+/).filter(Boolean), depth));
	};
	const unread: string[] = [];
	const read = scripts(line, unread);
	for (const text of read === undefined ? [line] : unread) loose(text);
	for (const script of read ?? []) {
		const tokens = lexLine(script);
		if (tokens === null) {
			loose(show(script));
			continue;
		}
		let words: string[] = [];
		for (const token of [...tokens, { op: ";" }]) {
			if ("word" in token) words.push(show(token.word));
			else if ("op" in token) {
				if (words.length > 0) found.push(...forms(words, depth));
				words = [];
			}
		}
	}
	return [...new Map(found.filter(({ text }) => text !== "").map((command) => [command.text, command])).values()];
}
