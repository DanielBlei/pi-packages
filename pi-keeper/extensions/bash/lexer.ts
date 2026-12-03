/** Lexes a line into words, and the commands and operands on it. */

import { basename } from "node:path";
import { RUNNER_VALUE_OPTIONS, WRAPPERS } from "../modes/command-names.ts";
import { canonicalize } from "./paths.ts";
import { caseless } from "./glob.ts";
import { stripPrefixes } from "./prefix.ts";
import type { SearchScan } from "./search.ts";

/** The command a unit really runs: leading keywords, assignments, wrappers (also by path), `exec` and rtk removed. */
export function launchedCommand(argv: readonly string[]): string[] {
	let words = [...argv];
	for (;;) {
		const before = words.length;
		const name = basename(words[0] ?? "");
		if (name !== words[0] && (name === "env" || WRAPPERS.has(name) || PIPE_WRAPPERS.has(name))) words[0] = name;
		if (words[0] === "exec") words = words.slice(1);
		words =
			stripPrefixes(
				words,
				words.map(() => false),
				false,
			)?.argv ?? words;
		words = canonicalize(stripPipeWrappers(words));
		if (words.length === before) return words;
	}
}

/** A token of a shell line: a word (quotes removed), an operator, or the target word of a redirection. */
type LineToken = { word: string } | { op: string } | { redirect: string };

/**
 * The tokens of a shell line as bash reads them for these checks: quotes removed, operators split out, a
 * newline as `;`, and each redirection as a `redirect` token holding its target (`2>&1` and `>&2` have none).
 * Null where the line is not read with confidence: a substitution, a process substitution, a heredoc, an
 * unterminated quote, a redirection with no target.
 */
export function lexLine(command: string): LineToken[] | null {
	if (/\$\(|`|<\(|>\(|<</.test(command)) return null;
	const out: LineToken[] = [];
	let word = "";
	let started = false;
	let bare = true;
	let pendingRedirect = false;
	let pendingWrite = false;
	let failed = false;
	const flush = (): void => {
		if (!started) return;
		if (pendingRedirect) {
			if (pendingWrite) out.push({ redirect: word });
		} else out.push(bare && (word === "{" || word === "}") ? { op: word } : { word });
		pendingRedirect = false;
		pendingWrite = false;
		word = "";
		started = false;
		bare = true;
	};
	const operator = (text: string): void => {
		flush();
		if (pendingRedirect) failed = true;
		out.push({ op: text });
	};
	let i = 0;
	while (i < command.length && !failed) {
		const ch = command[i] ?? "";
		if (ch === " " || ch === "\t") {
			flush();
			i++;
			continue;
		}
		if (ch === "\n") {
			operator(";");
			i++;
			continue;
		}
		if (ch === "#" && !started) {
			while (i < command.length && command[i] !== "\n") i++;
			continue;
		}
		if (ch === "'") {
			const end = command.indexOf("'", i + 1);
			if (end === -1) return null;
			word += command.slice(i + 1, end);
			started = true;
			bare = false;
			i = end + 1;
			continue;
		}
		if (ch === '"') {
			let j = i + 1;
			while (j < command.length && command[j] !== '"') {
				const c = command[j] ?? "";
				if (c === "\\" && '$`"\\\n'.includes(command[j + 1] ?? "\u0000")) {
					if (command[j + 1] !== "\n") word += command[j + 1];
					j += 2;
					continue;
				}
				word += c;
				j++;
			}
			if (j >= command.length) return null;
			started = true;
			bare = false;
			i = j + 1;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= command.length) return null;
			if (command[i + 1] !== "\n") {
				word += command[i + 1];
				started = true;
				bare = false;
			}
			i += 2;
			continue;
		}
		if (ch === ">" || ch === "<" || (ch === "&" && command[i + 1] === ">")) {
			// a number right before the operator, with no space, is the fd it redirects (`2>`)
			if (started && bare && !pendingRedirect && /^\d+$/.test(word)) {
				word = "";
				started = false;
			} else flush();
			if (pendingRedirect) {
				failed = true;
				break;
			}
			let j = i + (ch === "&" ? 2 : 1);
			if (ch === "<" && command[j] === "<") return null;
			if (command[j] === ">" || command[j] === "|") j++;
			if (command[j] === "&") {
				// a duplication or close (`>&2`, `2>&-`) writes no file; `>&file` does
				if (/[0-9-]/.test(command[j + 1] ?? "")) {
					j++;
					while (/[0-9]/.test(command[j] ?? "")) j++;
					if (command[j] === "-") j++;
					i = j;
					continue;
				}
				j++;
			}
			pendingRedirect = true;
			pendingWrite = ch !== "<" || command[i + 1] === ">";
			i = j;
			continue;
		}
		if (ch === "|") {
			const double = command[i + 1] === "|";
			operator(double ? "||" : "|");
			i += double || command[i + 1] === "&" ? 2 : 1;
			continue;
		}
		if (ch === "&") {
			if (command[i + 1] === "&") {
				operator("&&");
				i += 2;
			} else {
				operator("&");
				i++;
			}
			continue;
		}
		if (ch === ";") {
			const double = command[i + 1] === ";";
			operator(double ? ";;" : ";");
			i += double ? 2 : 1;
			continue;
		}
		if (ch === "(" || ch === ")") {
			operator(ch);
			i++;
			continue;
		}
		word += ch;
		started = true;
		i++;
	}
	if (failed) return null;
	flush();
	return pendingRedirect ? null : out;
}

/** A simple command of a line, and the indexes of the commands whose output it reads through a pipe. */
interface LineCommand {
	argv: string[];
	feeders: number[];
}

/**
 * The simple commands of a line, in order. A command after `|` is fed by the command before it, or, when that
 * is a group `( … )` or `{ … }`, by every command of the group. Redirect targets are not words.
 */
export function lineCommands(tokens: LineToken[]): LineCommand[] {
	const cmds: LineCommand[] = [];
	const groups: number[] = [];
	let argv: string[] = [];
	let feeders: number[] = [];
	let last: number[] = [];
	const finish = (): void => {
		if (argv.length === 0) return;
		cmds.push({ argv, feeders });
		last = [cmds.length - 1];
		argv = [];
	};
	for (const token of tokens) {
		if ("redirect" in token) continue;
		if ("word" in token) {
			argv.push(token.word);
			continue;
		}
		switch (token.op) {
			case "|":
				finish();
				feeders = last;
				break;
			case "(":
			case "{":
				finish();
				groups.push(cmds.length);
				break;
			case ")":
			case "}": {
				finish();
				const start = groups.pop() ?? 0;
				last = Array.from({ length: cmds.length - start }, (_, k) => start + k);
				break;
			}
			default:
				finish();
				feeders = [];
		}
	}
	finish();
	return cmds;
}

/** Commands that print their input's lines unchanged or filtered: a file list piped through them keeps its names. */
export const PASS_THROUGH = new Set([
	"sort",
	"uniq",
	"head",
	"tail",
	"grep",
	"egrep",
	"fgrep",
	"sed",
	"tr",
	"cut",
	"tee",
	"awk",
	"cat",
	"rev",
	"shuf",
]);

/** Commands that print no file's text when given files (a count, a size, a type, a digest, or they change the file). */
const NON_READING = new Set([
	"echo",
	"printf",
	"wc",
	"ls",
	"stat",
	"file",
	"du",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"md5sum",
	"sha1sum",
	"sha256sum",
	"sha512sum",
	"touch",
	"mkdir",
	"rmdir",
	"rm",
	"chmod",
]);

/** Launchers stripped before a command is judged: the wrappers, and the runners of RUNNER_VALUE_OPTIONS (not ssh: its first operand is a host). */
const PIPE_WRAPPERS = new Set([
	"nice",
	"time",
	"nohup",
	"command",
	"env",
	"stdbuf",
	"timeout",
	"setsid",
	"chronic",
	...Object.keys(RUNNER_VALUE_OPTIONS).filter((name) => name !== "ssh"),
]);

/** Options of the wrappers above that take a separate value (`nice -n 5`, `timeout -s KILL 5`). */
const LAUNCHER_VALUES: Record<string, string[]> = {
	nice: ["-n", "--adjustment"],
	timeout: ["-s", "-k", "--signal", "--kill-after"],
	env: ["-u", "--unset", "-C", "--chdir"],
	stdbuf: ["-i", "-o", "-e"],
	time: ["-f", "-o"],
};

/** The command a launcher runs: its options (with their values), `NAME=value` words (env), and the positional word of timeout, chrt and taskset are dropped. */
export function stripPipeWrappers(argv: string[]): string[] {
	let k = 0;
	while (k < argv.length && PIPE_WRAPPERS.has(basename(argv[k] ?? ""))) {
		const name = basename(argv[k] ?? "");
		const values = [...(LAUNCHER_VALUES[name] ?? []), ...(RUNNER_VALUE_OPTIONS[name] ?? [])];
		k++;
		let cpuGiven = false;
		while (k < argv.length) {
			const word = argv[k] ?? "";
			if (word.startsWith("-")) {
				k++;
				if (word === "-c" || word === "--cpu-list") cpuGiven = true;
				if (values.includes(word)) k++;
				continue;
			}
			if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
				k++;
				continue;
			}
			break;
		}
		// the positional word before the command: timeout's duration, chrt's priority, taskset's mask (not with -c)
		const positional = name === "timeout" || name === "chrt" || (name === "taskset" && !cpuGiven);
		if (positional && k < argv.length) k++;
	}
	return argv.slice(k);
}

/** True when a command named as the first word reads the files it is given (not in NON_READING; nothing named is the default `echo`). */
export function isReadingCommand(root: string | undefined): boolean {
	return root !== undefined && !NON_READING.has(basename(root));
}

/** Short xargs options that take a value (`-I {}`, `-n 1`); `-i`, `-e`, `-l` take an attached value only. */
const XARGS_VALUE_SHORT = "ILnPsEadj";

const XARGS_LONG_VALUE = new Set(["max-args", "max-procs", "max-chars", "delimiter", "arg-file", "process-slot-var", "jobs"]);

/** The command xargs runs: its first word after xargs' own options (none: the default `echo`). */
export function xargsCommand(args: string[]): string[] {
	for (let k = 0; k < args.length; k++) {
		const a = args[k] ?? "";
		if (a === "--") return args.slice(k + 1);
		if (a.startsWith("--")) {
			if (!a.includes("=") && XARGS_LONG_VALUE.has(a.slice(2))) k++;
			continue;
		}
		if (a.startsWith("-") && a.length > 1) {
			for (let c = 1; c < a.length; c++) {
				if (!XARGS_VALUE_SHORT.includes(a[c] ?? "")) continue;
				if (c === a.length - 1) k++;
				break;
			}
			continue;
		}
		return args.slice(k);
	}
	return [];
}

/** Short ls options that take a value (`-I PATTERN`, `-w N`, `-T N`), and the long ones. */
const LS_VALUE_SHORT = "IwT";

const LS_LONG_VALUE = new Set(["hide", "ignore", "width", "tabsize", "block-size", "format", "sort", "time-style", "time"]);

/** The directories an ls lists: its operands (not option values); `.` when none. */
export function lsOperands(args: string[]): string[] {
	const out: string[] = [];
	let options = true;
	for (let k = 0; k < args.length; k++) {
		const a = args[k] ?? "";
		if (options && a === "--") {
			options = false;
			continue;
		}
		if (options && a.startsWith("--")) {
			if (!a.includes("=") && LS_LONG_VALUE.has(a.slice(2))) k++;
			continue;
		}
		if (options && a.startsWith("-") && a.length > 1) {
			for (let c = 1; c < a.length; c++) {
				if (!LS_VALUE_SHORT.includes(a[c] ?? "")) continue;
				if (c === a.length - 1) k++;
				break;
			}
			continue;
		}
		out.push(a);
	}
	return out.length > 0 ? out : ["."];
}

/** The roots a find walks: the paths before its expression (after -H/-L/-P), `.` when none. */
/** The start paths of a `find`, past its leading options (`-H -L -P -O<n> -D <opts>`); "." when it names none. */
export function findRoots(args: readonly string[]): string[] {
	let k = 0;
	while (/^-([HLP]|D|O\d*)$/.test(args[k] ?? "")) k += args[k] === "-D" ? 2 : 1;
	const roots: string[] = [];
	for (; k < args.length && !/^[-(!]/.test(args[k] ?? ""); k++) roots.push(args[k] ?? "");
	return roots.length > 0 ? roots : ["."];
}

/** find's expression words that can keep names other than the `-name` glob: a negation, an alternative, a group, a prune. */
const FIND_COMPLEX = new Set(["!", "-not", "-o", "-or", "(", "-prune"]);

export const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/**
 * The walk of a find: every file under its roots, or, when its expression is a plain `-name G` / `-iname G`,
 * only the files whose name G matches (the same test as a recursive search's include).
 */
export function findScan(args: string[]): SearchScan {
	const scan = treeScan();
	if (args.some((a) => FIND_COMPLEX.has(a))) return scan;
	const at = args.findIndex((a) => a === "-name" || a === "-iname");
	const glob = at === -1 ? undefined : args[at + 1];
	if (glob !== undefined) scan.includes = [args[at] === "-iname" ? caseless(glob) : glob];
	return scan;
}

/** True for `git ls-files` that lists untracked files: `--others`, or a short cluster holding `o` (`-o`, `-io`). */
export function gitUntracked(args: string[]): boolean {
	return args.some((a) => a === "--others" || (/^-[A-Za-z]+$/.test(a) && a.includes("o")));
}

/** A walk of every file under the roots, with no include filter. */
export function treeScan(): SearchScan {
	return { recursive: true, unrestricted: false, roots: [], includes: [], excludes: [], excludeDirs: [] };
}
