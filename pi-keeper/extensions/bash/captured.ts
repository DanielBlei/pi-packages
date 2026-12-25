/**
 * A credential that is captured, or fed to a login, is not printed (ADR 0002). Only what is read with
 * certainty is exempted: any shape this does not know leaves the line as typed, so it asks as before.
 */

import { basename } from "node:path";
import { SHELLS } from "../modes/command-names.ts";
import { lexLine } from "./lexer.ts";
import { MAX_COMMAND_LENGTH } from "./paths.ts";

/** A `$(…)`, from its `$` to past its `)`. */
interface Sub {
	start: number;
	end: number;
}

/** One command of a line, between two operators. */
interface Stage {
	start: number;
	end: number;
	/** Its output is piped into the next stage. */
	piped: boolean;
	subs: Sub[];
}

/** A stage with its words read, each substitution a placeholder. */
interface Command extends Stage {
	/** Leading `NAME=value` words, also those of `export` and friends. */
	assigned: string[];
	/** The command and its arguments. */
	run: string[];
	redirects: string[];
}

/** Shell tracing shows every value, captured or not. */
const TRACES = /\bxtrace\b|\b(?:set|(?:ba|z|da|k)?sh)\s+(?:(?:[-+][a-zA-Z]*o\s+\S+|[-+]\S+)\s+)*-[a-zA-Z]*x/;

const ASSIGNS = /^([A-Za-z_]\w*)\+?=/;
const KEYWORDS = new Set(["then", "do", "else", "if", "elif", "while", "until", "!", "time", "fi", "done"]);
const DECLARERS = new Set(["export", "local", "readonly", "declare", "typeset"]);
/** Text filters that may stand between a printer and what takes its output. */
const FILTERS = new Set(["base64", "tr", "cut", "head", "tail", "jq", "grep"]);
const LOGINS = new Set(["docker", "podman", "buildah", "skopeo", "nerdctl", "helm", "crane", "oras", "gh", "oc"]);
/** Run a command that gets the variable in its environment: they would show it, or hand it to text that can. */
const SHOWS_ENVIRONMENT = /^(env|printenv|set|export|declare|typeset|eval|echo|printf|xargs|node|perl|ruby|python[\d.]*)$/;
const TESTS = new Set(["[", "[[", "test", "unset"]);
const PLACEHOLDER = /__pksub(\d+)__/g;

/** Index of the `)` that closes the substitution whose body starts at `from`, or -1. */
function closing(text: string, from: number, to: number): number {
	let depth = 1;
	let quote: string | undefined;
	for (let i = from; i < to; i++) {
		const ch = text[i];
		if (ch === "\\" && quote !== "'") i++;
		else if (quote === "'") {
			if (ch === "'") quote = undefined;
		} else if (ch === '"') quote = quote === '"' ? undefined : '"';
		else if (ch === "(" && (quote === undefined || text[i - 1] === "$")) depth++;
		else if (ch === ")" && quote === undefined) {
			if (--depth === 0) return i;
		} else if (ch === "'" && quote === undefined) quote = "'";
	}
	return -1;
}

/** The stages of `text[from, to)`; null for backticks, heredocs, subshells and anything left open. */
function split(text: string, from: number, to: number): Stage[] | null {
	const stages: Stage[] = [];
	let start = from;
	let subs: Sub[] = [];
	let double = false;
	const cut = (at: number, length: number, piped: boolean): void => {
		if (text.slice(start, at).trim() !== "") stages.push({ start, end: at, piped, subs });
		start = at + length;
		subs = [];
	};
	for (let i = from; i < to; i++) {
		const ch = text[i] ?? "";
		const next = text[i + 1] ?? "";
		if (ch === "\\") i++;
		else if (ch === "`") return null;
		else if (ch === "$" && next === "(") {
			const close = closing(text, i + 2, to);
			if (text[i + 2] === "(" || close === -1) return null;
			subs.push({ start: i, end: close + 1 });
			i = close;
		} else if (ch === '"') double = !double;
		else if (double) continue;
		else if (ch === "'") {
			const end = text.indexOf("'", i + 1);
			if (end === -1 || end >= to) return null;
			i = end;
		} else if (ch === "#" && (i === from || /[\s;&|]/.test(text[i - 1] ?? ""))) {
			while (i + 1 < to && text[i + 1] !== "\n") i++;
		} else if (ch === "(" || ch === ")" || (ch === "<" && next === "<")) return null;
		else if (ch === ";" || ch === "\n") cut(i, 1, false);
		else if (ch === "|") {
			if (text[i - 1] === ">") continue;
			const or = next === "|";
			cut(i, or || next === "&" ? 2 : 1, !or);
			if (or || next === "&") i++;
		} else if (ch === "&") {
			if (text[i - 1] === ">" || next === ">") continue;
			cut(i, next === "&" ? 2 : 1, false);
			if (next === "&") i++;
		}
	}
	if (double) return null;
	cut(to, 0, false);
	return stages;
}

function read(text: string, stage: Stage): Command | null {
	let line = "";
	let at = stage.start;
	stage.subs.forEach((sub, k) => {
		line += `${text.slice(at, sub.start)}__pksub${k}__`;
		at = sub.end;
	});
	const tokens = lexLine(line + text.slice(at, stage.end));
	if (tokens === null || tokens.some((token) => "op" in token)) return null;
	const words = tokens.flatMap((token) => ("word" in token ? [token.word] : []));
	let k = 0;
	while (KEYWORDS.has(words[k] ?? "")) k++;
	const assigned: string[] = [];
	const declares = DECLARERS.has(words[k] ?? "") && words.slice(k + 1).some((word) => ASSIGNS.test(word));
	if (declares) {
		for (k++; /^-[a-zA-Z]+$/.test(words[k] ?? ""); k++) if (words[k]?.includes("p")) return null;
	}
	while (ASSIGNS.test(words[k] ?? "")) assigned.push(words[k++] as string);
	const run = words.slice(k);
	if (run[0] === "rtk") run.shift();
	const redirects = tokens.flatMap((token) => ("redirect" in token ? [token.redirect] : []));
	return { ...stage, assigned, run, redirects };
}

/** Its output goes nowhere but on: no file, no terminal, no stderr. */
function keepsOutput(text: string, stage: Command): boolean {
	return stage.redirects.every((target) => target === "/dev/null") && !/(?<!2)>&\s*\d/.test(text.slice(stage.start, stage.end));
}

/** A login that reads the secret from its stdin. */
function readsSecretStdin({ run }: Command): boolean {
	const name = basename(run[0] ?? "");
	return LOGINS.has(name) && run.includes("login") && run.includes(name === "gh" ? "--with-token" : "--password-stdin");
}

/** True when what `stages[k]` prints goes through filters into a stdin login and nowhere else. */
function feedsLogin(text: string, stages: readonly Command[], k: number): boolean {
	for (let j = k; stages[j]?.piped === true && keepsOutput(text, stages[j] as Command); j++) {
		const next = stages[j + 1];
		if (next === undefined) return false;
		if (readsSecretStdin(next)) return true;
		if (!FILTERS.has(basename(next.run[0] ?? ""))) return false;
	}
	return false;
}

/** True when the word at `k` only goes into a request header or a login, never to the output. */
function isSink(run: readonly string[], k: number): boolean {
	const name = basename(run[0] ?? "");
	const word = run[k] ?? "";
	const before = run[k - 1] ?? "";
	if (name === "curl" || name === "wget") {
		// verbose modes print the request's headers
		const shows = name === "curl" ? /^(-[a-zA-Z]*v|--verbose|--trace|--libcurl)/ : /^(-[a-zA-Z]*d|--debug)/;
		if (run.some((a) => shows.test(a))) return false;
		return /^(-[a-zA-Z]*[Hu]|--header|--user|--oauth2-bearer)$/.test(before) || /^(--header=|--user=|-H)/.test(word);
	}
	// a cluster client sends its token as a header; raised verbosity prints it
	const client = (name === "oc" || name === "kubectl") && !run.some((a) => /^(-v|--v|--loglevel)/.test(a));
	if (client && (before === "--token" || word.startsWith("--token="))) return true;
	if (LOGINS.has(name) && run.includes("login")) return /^(-p|--password|--token)$/.test(before) || /^--(password|token)=/.test(word);
	return false;
}

/** A printer's substitution whose own text writes nowhere and shows nothing. */
function capturable(text: string, sub: Sub, prints: (script: string) => boolean): boolean {
	const stages = split(text, sub.start + 2, sub.end - 1);
	const commands = stages?.map((stage) => (stage.subs.length === 0 ? read(text, stage) : null));
	if (stages === null || commands === undefined || commands.some((command) => command === null)) return false;
	const [first, ...filters] = commands as Command[];
	if (first === undefined || !prints(text.slice(first.start, first.end))) return false;
	// `auth status` prints to stderr, and these clients can write what they read to a file
	if (first.run.includes("status") || /^(node|nodejs|bun|deno|perl|ruby)$/.test(basename(first.run[0] ?? ""))) return false;
	if (/^(op|gpg2?)$/.test(basename(first.run[0] ?? "")) && first.run.some((a) => /^(-o|--output|--out-file)/.test(a))) return false;
	return (
		(commands as Command[]).every((command, k) => keepsOutput(text, command) && (command.piped || k === commands.length - 1)) &&
		filters.every((command) => FILTERS.has(basename(command.run[0] ?? "")))
	);
}

/** Every command of the line, those inside substitutions included (`group` keeps each pipeline with its own). */
function commandsOf(text: string, from: number, to: number, skip: (sub: Sub) => boolean, out: Command[][], depth = 0): boolean {
	const stages = split(text, from, to);
	if (stages === null || depth > 3) return false;
	const group: Command[] = [];
	for (const stage of stages) {
		const command = read(text, stage);
		if (command === null) return false;
		group.push(command);
		for (const sub of stage.subs) if (!skip(sub) && !commandsOf(text, sub.start + 2, sub.end - 1, skip, out, depth + 1)) return false;
	}
	out.push(group);
	return true;
}

/**
 * `command` without the credential printers whose output is only captured or fed to a login, and without the
 * `echo` that pipes a variable into one. Unchanged when the line shows such a value, or can't be read.
 * `prints`: whether a command prints a credential.
 */
export function withoutCaptured(command: string, prints: (script: string) => boolean): string {
	if (command.length > MAX_COMMAND_LENGTH || !/\$|\|/.test(command) || TRACES.test(command)) return command;
	const printer = new Map<number, boolean>();
	const isPrinter = (sub: Sub): boolean => {
		let found = printer.get(sub.start);
		if (found === undefined) printer.set(sub.start, (found = prints(command.slice(sub.start + 2, sub.end - 1))));
		return found;
	};
	const groups: Command[][] = [];
	if (!commandsOf(command, 0, command.length, isPrinter, groups)) return command;
	const hidden: Array<Sub & { as: string }> = [];
	const names = new Set<string>();
	for (const stages of groups) {
		for (const [k, stage] of stages.entries()) {
			const words = [...stage.assigned, ...stage.run];
			const placed = new Set<number>();
			for (const [at, word] of words.entries()) {
				for (const match of word.matchAll(PLACEHOLDER)) {
					const n = Number(match[1]);
					const sub = stage.subs[n] as Sub;
					if (!isPrinter(sub)) continue;
					const name = at < stage.assigned.length ? ASSIGNS.exec(word)?.[1] : undefined;
					const root = basename(stage.run[0] ?? "");
					const captured =
						name === undefined ? isSink(stage.run, at - stage.assigned.length) : !SHOWS_ENVIRONMENT.test(root) && !SHELLS.has(root);
					if (!captured || !capturable(command, sub, prints)) return command;
					if (name !== undefined) names.add(name);
					placed.add(n);
					hidden.push({ ...sub, as: "captured" });
				}
			}
			// a printer in a redirect target or a keyword position is not understood
			if (stage.subs.some((sub, n) => isPrinter(sub) && !placed.has(n))) return command;
			if (stage.subs.length === 0 && feedsLogin(command, stages, k) && prints(command.slice(stage.start, stage.end)))
				hidden.push({ start: stage.start, end: stage.end, as: " true " });
		}
	}
	for (const stages of groups) {
		for (const [k, stage] of stages.entries()) {
			const root = basename(stage.run[0] ?? "");
			const echoes = root === "echo" || root === "printf";
			// `echo "$TOKEN" | docker login --password-stdin`, whoever set the variable
			if (echoes && stage.subs.length === 0 && stage.run.some((a) => a.includes("$")) && feedsLogin(command, stages, k)) {
				hidden.push({ start: stage.start, end: stage.end, as: " true " });
				continue;
			}
			for (const name of names) {
				// `${#NAME}` is its length
				const mentions = new RegExp(`(?<!\\$\\{#)\\b${name}\\b`);
				const assigned = stage.assigned.filter((word) => !word.startsWith(`${name}=__pksub`));
				if (assigned.some((word) => mentions.test(word.slice(word.indexOf("=") + 1)))) return command;
				if (TESTS.has(root) || (root === "export" && !stage.run.includes("-p"))) continue;
				if (stage.redirects.some((target) => mentions.test(target))) return command;
				if (stage.run.some((word, at) => mentions.test(word) && !isSink(stage.run, at))) return command;
			}
		}
	}
	let out = command;
	for (const { start, end, as } of hidden.sort((a, b) => b.start - a.start)) out = out.slice(0, start) + as + out.slice(end);
	return out;
}
