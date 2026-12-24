/**
 * What a command line reads of the directories it touches: names only, the files it names, or what git tracks
 * (AGENT-2, docs/adr/0011-agentic-mode.md). Closed lists: a line with anything else on it may read the whole tree,
 * since a list of names becomes a read in too many ways (`xargs`, awk's `getline`, `tar -T -`, a loop).
 */

import { basename } from "node:path";
import { NON_READING_COMMANDS } from "./outside-reads.ts";
import { lexLine, lineCommands } from "./lexer.ts";
import { DIR_CHANGERS } from "./walk.ts";

/** `names`: file names and sizes. `files`: also the content of files it names. `git`: also what git tracks. */
export type Reach = "names" | "files" | "git" | "tree";
const ORDER: readonly Reach[] = ["names", "files", "git", "tree"];

/** Commands that show names, sizes or types, and the options that make them do more: run a command, delete, write or print a file. */
const LISTERS: Record<string, RegExp | undefined> = {
	ls: undefined,
	pwd: undefined,
	test: undefined,
	"[": undefined,
	stat: undefined,
	realpath: undefined,
	readlink: undefined,
	du: /^--f/,
	tree: /^--(f|in)|^-[a-zA-Z]*o/,
	file: /^--f|^-[a-zA-Z]*[fC]/,
	find: /^-(exec|ok|delete|fprint|fls|files0)/,
	fd: /^--(exec|b)|^-[a-zA-Z]*[xX]/,
	fdfind: /^--(exec|b)|^-[a-zA-Z]*[xX]/,
};

/**
 * Filters and readers that never enter a directory: their options that take a value, and how many operands come
 * before the files. An option that names a file, or recurses, is refused (`--f…` is `--files0-from` or `--file`).
 */
const READERS: Record<string, { valued: string; before: number; refused?: RegExp }> = {
	cat: { valued: "", before: 0 },
	nl: { valued: "bdfhilnsvw", before: 0 },
	head: { valued: "nc", before: 0 },
	tail: { valued: "nc", before: 0 },
	wc: { valued: "", before: 0 },
	sort: { valued: "ktS", before: 0, refused: /^-[a-zA-Z]*[oT]|^--(o|t|c)/ },
	uniq: { valued: "fsw", before: 0 },
	cut: { valued: "bcdf", before: 0 },
	tr: { valued: "", before: 2 },
	column: { valued: "csoN", before: 0 },
	grep: { valued: "mABC", before: 1, refused: /^-[a-zA-Z]*[rRfde]|^--(r|d|i|e)/ },
};

/** What rtk passes on with the same meaning. `rtk test` runs a command, and its readers search a directory when no file is named. */
const VIA_RTK = new Set(["ls", "tree", "find", "git"]);

/** A word the shell or the command still expands: which file it is can't be said. */
const EXPANDS = /[$*?[{]/;

/** Git subcommands that read more than the tracked files, or write what they read elsewhere. */
const GIT_BEYOND = new Set(["archive", "bundle", "clone", "stash"]);

function readerReach(name: string, args: readonly string[], fed: boolean): Reach {
	const { valued, before, refused } = READERS[name] as (typeof READERS)[string];
	const operands: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "-" || !arg.startsWith("-")) operands.push(arg);
		else if (/^--f/.test(arg) || refused?.test(arg)) return "tree";
		else if (arg.length === 2 && valued.includes(arg[1] ?? "")) i++;
	}
	const files = operands.slice(before).filter((word) => word !== "-");
	if (files.length === 0) return fed ? "names" : "tree";
	return files.some((word) => EXPANDS.test(word)) ? "tree" : "files";
}

function gitReach(args: readonly string[]): Reach {
	const beyond = (word: string): boolean => GIT_BEYOND.has(word) || /^--(no-i|unt|no-ex|inc|out)/.test(word);
	// two paths outside a repository make `git diff` compare them as plain files
	const at = args.indexOf("diff");
	return args.some(beyond) || (at !== -1 && args.slice(at).some((word) => /^(\/|~|\.\.?(\/|$))/.test(word))) ? "tree" : "git";
}

function reachOf(argv: readonly string[], fed: boolean): Reach {
	const viaRtk = basename(argv[0] ?? "") === "rtk";
	const [root = "", ...args] = viaRtk ? argv.slice(1) : argv;
	const name = viaRtk ? root : basename(root);
	if (viaRtk && !VIA_RTK.has(name)) return "tree";
	if (DIR_CHANGERS.has(name) || (NON_READING_COMMANDS.has(name) && name !== "command")) return "names";
	if (Object.hasOwn(LISTERS, name)) return LISTERS[name] !== undefined && args.some((arg) => LISTERS[name]?.test(arg)) ? "tree" : "names";
	if (name === "git") return gitReach(args);
	return Object.hasOwn(READERS, name) ? readerReach(name, args, fed) : "tree";
}

/** Quoted text, and an input redirect in what is left: the file behind it is named by no command. */
export const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
export const READS_INPUT = /</;

/** The most any command of the line reads. A line that can't be read, or that substitutes a command, reads the tree. */
export function reachOfLine(command: string): Reach {
	if (/`|\$\(|[<>]\(|<</.test(command) || READS_INPUT.test(command.replace(QUOTED, ""))) return "tree";
	const tokens = lexLine(command);
	if (tokens === null) return "tree";
	let most: Reach = "names";
	for (const { argv, feeders } of lineCommands(tokens)) {
		// an unquoted variable may hold an option (`find $X`): only a `$` that names one counts, not a regex's end
		const reach = argv.some((word) => /\$[\w{@*#?!-]/.test(word)) ? "tree" : reachOf(argv, feeders.length > 0);
		if (ORDER.indexOf(reach) > ORDER.indexOf(most)) most = reach;
	}
	return most;
}
