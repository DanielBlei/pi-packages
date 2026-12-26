/**
 * A credential that is captured, or fed to a login, is not printed (ADR 0002). Only what is read with
 * certainty is exempted: any shape this does not know leaves the line as typed, so it asks as before.
 */

import { basename } from "node:path";
import { SHELLS } from "../modes/command-names.ts";
import { ASSIGNS, readCommands, SUB, type Command, type Sub } from "./line-reader.ts";
import { MAX_COMMAND_LENGTH } from "./paths.ts";

/** Shell tracing shows every value, captured or not. */
const TRACES = /\bxtrace\b|\b(?:set|(?:ba|z|da|k)?sh)\s+(?:(?:[-+][a-zA-Z]*o\s+\S+|[-+]\S+)\s+)*-[a-zA-Z]*x/;

/** Text filters that may stand between a printer and what takes its output. */
const FILTERS = new Set(["base64", "tr", "cut", "head", "tail", "jq", "grep"]);
const LOGINS = new Set(["docker", "podman", "buildah", "skopeo", "nerdctl", "helm", "crane", "oras", "gh", "oc"]);
/** Run a command that gets the variable in its environment: they would show it, or hand it to text that can. */
const SHOWS_ENVIRONMENT = /^(env|printenv|set|export|declare|typeset|eval|echo|printf|xargs|node|perl|ruby|python[\d.]*)$/;
const TESTS = new Set(["[", "[[", "test", "unset"]);

/** Its output goes nowhere but on: no file, no terminal, no stderr. */
function keepsOutput({ redirects, duplicates }: Command): boolean {
	return !duplicates && redirects.every((target) => target === "/dev/null");
}

/** A login that reads the secret from its stdin. */
function readsSecretStdin({ run }: Command): boolean {
	const name = basename(run[0] ?? "");
	return LOGINS.has(name) && run.includes("login") && run.includes(name === "gh" ? "--with-token" : "--password-stdin");
}

/** True when what `commands[k]` prints goes through filters into a stdin login and nowhere else. */
function feedsLogin(commands: readonly Command[], k: number): boolean {
	for (let j = k; commands[j]?.piped === true && keepsOutput(commands[j] as Command); j++) {
		const next = commands[j + 1];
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
function capturable(command: string, sub: Sub, prints: (script: string) => boolean): boolean {
	const commands = readCommands(command.slice(sub.start + 2, sub.end - 1), sub.start + 2);
	const [first, ...filters] = commands ?? [];
	if (commands === null || first === undefined || !prints(command.slice(first.start, first.end))) return false;
	// `auth status` prints to stderr, and these clients can write what they read to a file
	const name = basename(first.run[0] ?? "");
	if (first.run.includes("status") || /^(node|nodejs|bun|deno|perl|ruby)$/.test(name)) return false;
	if (/^(op|gpg2?)$/.test(name) && first.run.some((a) => /^(-o|--output|--out-file)/.test(a))) return false;
	return (
		commands.every((c, k) => c.subs.length === 0 && keepsOutput(c) && (c.piped || k === commands.length - 1)) &&
		filters.every((c) => FILTERS.has(basename(c.run[0] ?? "")))
	);
}

/** The commands of the line and of its substitutions, `skip`ped ones aside; each pipeline stays together. */
function allCommands(script: string, base: number, skip: (sub: Sub) => boolean, depth = 0): Command[] | null {
	const commands = depth > 3 ? null : readCommands(script, base);
	if (commands === null) return null;
	const all = [...commands];
	for (const sub of commands.flatMap((c) => c.subs)) {
		if (skip(sub)) continue;
		const inner = allCommands(script.slice(sub.start - base + 2, sub.end - base - 1), sub.start + 2, skip, depth + 1);
		if (inner === null) return null;
		all.push(...inner);
	}
	return all;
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
	const commands = allCommands(command, 0, isPrinter);
	if (commands === null) return command;
	const hidden: Array<{ start: number; end: number; as: string }> = [];
	const names = new Set<string>();
	for (const [k, c] of commands.entries()) {
		const root = basename(c.run[0] ?? "");
		const placed = new Set<Sub>();
		for (const [at, word] of [...c.assigned, ...c.run].entries()) {
			for (const match of word.matchAll(SUB)) {
				const sub = c.subs.find((s) => s.mark === match[1]) as Sub;
				if (!isPrinter(sub)) continue;
				const name = at < c.assigned.length ? ASSIGNS.exec(word)?.[1] : undefined;
				const captured = name === undefined ? isSink(c.run, at - c.assigned.length) : !SHOWS_ENVIRONMENT.test(root) && !SHELLS.has(root);
				if (!captured || !capturable(command, sub, prints)) return command;
				if (name !== undefined) names.add(name);
				placed.add(sub);
				hidden.push({ ...sub, as: "captured" });
			}
		}
		// a printer in a redirect target or a keyword position is not understood
		if (c.subs.some((sub) => isPrinter(sub) && !placed.has(sub))) return command;
		// `gh auth token | docker login …`, and `echo "$TOKEN" | docker login …`, whoever set the variable
		const echoes = (root === "echo" || root === "printf") && c.run.some((a) => a.includes("$"));
		if (c.subs.length === 0 && feedsLogin(commands, k) && (echoes || prints(command.slice(c.start, c.end))))
			hidden.push({ start: c.start, end: c.end, as: " true " });
	}
	for (const c of commands) {
		const root = basename(c.run[0] ?? "");
		// the `echo` hidden above
		if (hidden.some((h) => h.start === c.start && h.as === " true ")) continue;
		for (const name of names) {
			// `${#NAME}` is its length
			const mentions = new RegExp(`(?<!\\$\\{#)\\b${name}\\b`);
			const assigned = c.assigned.filter((word) => !(word.startsWith(`${name}=`) && word.slice(name.length + 1).search(SUB) === 0));
			if (assigned.some((word) => mentions.test(word.slice(word.indexOf("=") + 1)))) return command;
			if (TESTS.has(root) || (root === "export" && !c.run.includes("-p"))) continue;
			if (c.redirects.some((target) => mentions.test(target))) return command;
			if (c.run.some((word, at) => mentions.test(word) && !isSink(c.run, at))) return command;
		}
	}
	let out = command;
	for (const { start, end, as } of hidden.sort((a, b) => b.start - a.start)) out = out.slice(0, start) + as + out.slice(end);
	return out;
}
