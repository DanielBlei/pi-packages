/** The units a command runs, and privilege checks on them. */

import { basename } from "node:path";
import { COMMAND_RUNNERS, PRIVILEGE_COMMANDS, RTK_RUNNERS, RUNNER_VALUE_OPTIONS, SHELLS } from "../modes/command-names.ts";
import { MAX_COMMAND_LENGTH, isRemoval } from "./paths.ts";
import { feedScripts, looseUnits, tokenize } from "./tokenizer.ts";
import { ASSIGNMENT, extractStdinFeeds, shellScript, stripPrefixes } from "./prefix.ts";

/** The command strings a launched command hands to a shell or runs itself (`bash -c`, `eval`, `rtk run`, `find -exec`). */
export function nestedScripts(unit: readonly string[]): string[] {
	const [root, ...args] = unit;
	if (root === undefined) return [];
	const scripts: string[] = [];
	if (SHELLS.has(basename(root))) {
		const script = shellScript(args);
		if (script !== undefined) scripts.push(script);
	}
	if (root === "eval") scripts.push(args.join(" "));
	if (root === "rtk") {
		const [sub, ...rest] = args.slice(args.findIndex((a) => !a.startsWith("-")));
		if (sub === "run" || RTK_RUNNERS.has(sub ?? "")) scripts.push(rest.join(" "));
	}
	for (const inner of runnerInner([...unit], false)) scripts.push(inner.map(shellWord).join(" "));
	return scripts;
}

// ---------------------------------------------------------------------------
// Deny / ask detection
// ---------------------------------------------------------------------------

/**
 * Every simple command in `command`, prefix-stripped (loose), including
 * commands inside `sh -c '<script>'` and `eval ...`. Falls back to a loose
 * split when the tokenizer rejects the command.
 */
export function scanUnits(command: string, depth = 0, remote = true): string[][] {
	const segments = command.length <= MAX_COMMAND_LENGTH ? tokenize(command) : null;
	const units: string[][] = [];
	let raw: string[][];
	if (segments !== null) {
		raw = segments.map((s) => s.argv);
	} else {
		// heredoc/here-string text is data, except when a shell reads it or bash expands substitutions in it
		const { text, feeds } = extractStdinFeeds(command);
		raw = looseUnits(text);
		if (depth < 4) for (const script of feedScripts(feeds)) units.push(...scanUnits(script, depth + 1, remote));
	}
	for (const argv of raw) {
		const unit =
			stripPrefixes(
				argv,
				argv.map(() => false),
				false,
			)?.argv ?? argv;
		if (unit.length === 0) {
			// a bare `env` (options and NAME=value words only) prints the environment: keep it as a unit
			if (basename(argv[0] ?? "") === "env") units.push(argv);
			continue;
		}
		units.push(unit);
		if (depth >= 4) continue;
		const [root, ...args] = unit;
		if (SHELLS.has(basename(root))) {
			const script = shellScript(args);
			if (script !== undefined) units.push(...scanUnits(script, depth + 1, remote));
		}
		if (root === "eval") units.push(...scanUnits(args.join(" "), depth + 1, remote));
		if (root === "rtk") units.push(...rtkInnerUnits(args, depth));
		// the command a runner or launcher runs (`exec make deploy`, `ionice sudo id`): scanned like any command
		for (const inner of runnerInner(unit, remote)) units.push(...scanUnits(inner.map(shellWord).join(" "), depth + 1, remote));
	}
	return units;
}

/**
 * Every simple command in `command` (loose-stripped; includes `sh -c`,
 * `eval`, rtk-proxied and heredoc-substituted commands). For matching user
 * ask/deny rules, which only make things stricter.
 */
export function commandUnits(command: string): string[][] {
	return scanUnits(command);
}

/**
 * Commands proxied by rtk: `rtk git push` → `git push`, `rtk proxy cmd`
 * (also err/test/summary) → `cmd`, `rtk run "<script>"` → the script's
 * commands.
 */
export function rtkInnerUnits(args: string[], depth: number): string[][] {
	const rest = args.slice(args.findIndex((a) => !a.startsWith("-")));
	if (rest.length === 0 || rest[0].startsWith("-")) return [];
	const [sub, ...subArgs] = rest;
	if (sub === "run") return scanUnits(subArgs.join(" "), depth + 1);
	if (RTK_RUNNERS.has(sub)) return subArgs.length > 0 ? scanUnits(subArgs.join(" "), depth + 1) : [];
	return [rest];
}

/** Flags of find/fd after which the next word is a command they execute. */
export const EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir", "-x", "-X", "--exec", "--exec-batch"]);

/**
 * Inner commands run by a command runner (`xargs git push`,
 * `find . -exec rm {} ;`). For find/fd only words after an exec flag; for
 * other runners the first two non-flag positions.
 */
function innerCommands(unit: string[]): string[][] {
	const [root, ...args] = unit;
	if (root === undefined || !COMMAND_RUNNERS.has(basename(root))) return [];
	if (root === "find" || root === "fd") {
		return args.flatMap((a, j) => (EXEC_FLAGS.has(a) && j + 1 < args.length ? [args.slice(j + 1)] : []));
	}
	const positions = args.flatMap((a, j) => (a.startsWith("-") ? [] : [j])).slice(0, 2);
	return positions.map((j) => args.slice(j)).filter((inner) => inner[0] !== root);
}

/** A command that runs another command given in its arguments: never a rememberable prefix, and never covers what it launches. */
export function isRunnerName(name: string): boolean {
	return COMMAND_RUNNERS.has(name) || Object.hasOwn(RUNNER_VALUE_OPTIONS, name) || name === "builtin";
}

/** A word as one single-quoted shell word, so re-tokenizing the joined words gives the same argv. */
export const shellWord = (word: string): string => `'${word.replace(/'/g, "'\\''")}'`;

/**
 * The commands a unit runs as its arguments: `script -c 'cmd'` runs `sh -c 'cmd'`;
 * a launcher in RUNNER_VALUE_OPTIONS (`ionice -c 2 cmd`, `ssh -p 22 host cmd`,
 * `busybox sh -c …`) runs the command from each word that is not one of its value
 * options; the other runners go through innerCommands.
 */
export function runnerInner(unit: string[], remote = true): string[][] {
	const [root, ...args] = unit;
	const name = basename(root ?? "");
	if (name === "script") {
		const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
		return c === -1 || args[c + 1] === undefined ? [] : [["sh", "-c", args[c + 1]]];
	}
	// ssh runs its -o ProxyCommand / LocalCommand locally; the words after the host run on the remote side
	if (name === "ssh") return [...sshLocalCommands(args), ...(remote ? valueShapedInner(args, RUNNER_VALUE_OPTIONS.ssh) : [])];
	if (name === "tmux") return tmuxInner(args);
	if (name === "screen") return screenInner(args);
	if (!Object.hasOwn(RUNNER_VALUE_OPTIONS, name)) return innerCommands(unit);
	return valueShapedInner(args, RUNNER_VALUE_OPTIONS[name]);
}

/** The command from each word that is not one of the launcher's value options (`ionice -c 2 cmd`). */
function valueShapedInner(args: string[], values: readonly string[]): string[][] {
	const inner: string[][] = [];
	for (let j = 0; j < args.length; j++) {
		if (args[j].startsWith("-")) {
			if (values.includes(args[j])) j++;
			continue;
		}
		inner.push(args.slice(j));
	}
	return inner;
}

/** `ssh -o ProxyCommand=CMD` and `-o LocalCommand=CMD`: a local shell command. */
function sshLocalCommands(args: string[]): string[][] {
	const out: string[][] = [];
	for (let j = 0; j < args.length; j++) {
		let option: string | undefined;
		if (args[j] === "-o") option = args[++j];
		else if (/^-o./.test(args[j])) option = args[j].slice(2);
		const m = option === undefined ? null : /^(ProxyCommand|LocalCommand)\s*=?\s*(.+)$/i.exec(option);
		if (m !== null) out.push(["sh", "-c", m[2]]);
	}
	return out;
}

/** tmux options that take a value (the union over the commands below). */
const TMUX_VALUE_OPTIONS = ["-c", "-e", "-F", "-f", "-l", "-n", "-L", "-p", "-S", "-s", "-t", "-x", "-y"];

/** tmux commands whose trailing words are a shell command (`new -d 'cmd'`, `run-shell cmd`). */
const TMUX_COMMAND_SUBCOMMANDS = new Set(["new", "new-session", "new-window", "split-window", "respawn-pane", "run-shell", "run"]);

/** Index of the first word after the options (a value option takes the next word too). */
function skipOptionWords(words: readonly string[], values: readonly string[]): number {
	let k = 0;
	while (k < words.length && words[k].startsWith("-")) k += values.includes(words[k]) ? 2 : 1;
	return k;
}

/** tmux: the trailing command of new/split/respawn/run-shell, and the keys of send-keys (typed into a shell). */
function tmuxInner(args: string[]): string[][] {
	const s = skipOptionWords(args, TMUX_VALUE_OPTIONS);
	const sub = args[s];
	const rest = args.slice(s + 1);
	if (sub === "send-keys" || sub === "send") {
		const keys = rest.slice(skipOptionWords(rest, TMUX_VALUE_OPTIONS)).filter((w) => w !== "Enter");
		return keys.length > 0 ? [["sh", "-c", keys.join(" ")]] : [];
	}
	if (!TMUX_COMMAND_SUBCOMMANDS.has(sub ?? "")) return [];
	const k = skipOptionWords(rest, TMUX_VALUE_OPTIONS);
	return k < rest.length ? [["sh", "-c", rest.slice(k).join(" ")]] : [];
}

/** screen: the command after its options (`-dmS name cmd`; the -S, -c and -T values are skipped). */
function screenInner(args: string[]): string[][] {
	let k = 0;
	while (k < args.length && args[k].startsWith("-")) {
		if (/^-[A-Za-z]+$/.test(args[k]) && /[ScT]/.test(args[k].slice(1))) k++;
		k++;
	}
	return k < args.length ? [args.slice(k)] : [];
}

export function isPrivilegedUnit(unit: string[], depth = 0): boolean {
	const root = basename(unit[0] ?? "");
	if (PRIVILEGE_COMMANDS.has(root)) return true;
	if (root === "rtk" && depth < 3) {
		const inner = rtkInnerUnits(unit.slice(1), depth).map(
			(u) =>
				stripPrefixes(
					u,
					u.map(() => false),
					false,
				)?.argv ?? u,
		);
		if (inner.some((u) => isPrivilegedUnit(u, depth + 1))) return true;
	}
	// a remote command (after the ssh host) runs under the remote account, not locally: only local commands count here
	return depth < 4 && runnerInner(unit, false).some((inner) => isPrivilegedUnit(inner, depth + 1));
}

/**
 * True when the command runs privilege escalation anywhere (sudo, su, doas,
 * pkexec, run0), including through a variable as the command when the
 * command names one (`x=sudo; $x ls`).
 */
export function isPrivilegedCommand(command: string): boolean {
	const units = scanUnits(command, 0, false);
	if (units.some(isPrivilegedUnit)) return true;
	if (!units.some((unit) => (unit[0] ?? "").startsWith("$"))) return false;
	return looseUnits(command)
		.flat()
		.some((w) => PRIVILEGE_COMMANDS.has(basename(w.replace(ASSIGNMENT, ""))));
}

export interface PathContext {
	cwd: string;
	/** Per-session scratch dir: writable in every mode, not "outside the cwd", not protected. */
	scratchDir?: string;
	/** Trusted `/tmp/pi-keeper-*` dirs are writable like the scratch dir (default and auto mode). */
	sharedScratch?: boolean;
	/** pi agent dir (~/.pi/agent); its contents are protected. */
	agentDir?: string;
	/** The session plan file; exempt from protected/outside-cwd checks. */
	planFile?: string;
	/**
	 * Set in auto only: top-level names under the OS temp dir this session created. Presence turns on the places auto
	 * writes without asking (new temp entries, the plan file and subagent reports from bash).
	 */
	tempEntries?: readonly string[];
	/** Calls whose secret ask was answered for the session (read by `evaluate`). */
	secretCalls?: readonly string[];
	/** Directories granted for running commands in ("Yes, allow running commands in <dir>/ this session"). */
	outsideRunDirs?: readonly string[];
	/** Realpaths of directories whose contents the user allowed reading for this session (outside-cwd reads only; secrets still ask). */
	outsideReadDirs?: readonly string[];
	/**
	 * Realpaths of the skill directories the model was told about (the
	 * `dirname` of each `<available_skills>` `<location>`): pi names those
	 * files as readable, so reading them is not an outside-cwd read. Secrets
	 * still ask.
	 */
	skillDirs?: readonly string[];
	/** Hosts the user allowed fetching from (session and project grants); no host is allowed by default. */
	fetchHosts?: readonly string[];
	/** Realpaths of git repository roots the user allowed git to run in from another directory (session grants, see gitRepoRootOf). */
	gitRepos?: readonly string[];
}

/** True when any simple command of `command` (also inside `sh -c`, behind rtk or a package manager) removes things: `rm`, `git rm`, `docker rmi`, `pip uninstall`, ... */
export function hasRemoval(command: string): boolean {
	return scanUnits(command).some((unit) => isRemoval(unit));
}
