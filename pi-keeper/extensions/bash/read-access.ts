import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { RTK_DISPLAY_FLAGS } from "../modes/command-names.ts";
import { CHECKSUM_COMMANDS } from "../modes/write-flags.ts";
import {
	canonicalize,
	expandHome,
	gitRepoRootOf,
	isInProject,
	isInsideScratch,
	lstatOk,
	otherUserTilde,
	resolvePath,
	type Scratch,
	type Segment,
} from "./paths.ts";
import { climbsThroughLink } from "./tokenizer.ts";
import { stripPrefixes } from "./prefix.ts";
import type { PathContext } from "./scan.ts";
import { lexLine } from "./lexer.ts";
import { AWK_COMMANDS } from "./git-and-flags.ts";
import { DIR_CHANGERS, canEnter } from "./walk.ts";
import { gitRunsInOtherRepo, rootOf, segmentDirs } from "./segment.ts";
import { gitSubcommandStart } from "./git-repos.ts";
import { secretSearchHits } from "./search.ts";
import { isSecretCommand } from "./secrets.ts";
import { NON_READING_COMMANDS, isOutsideCwdRead, outsideCwdReadPaths } from "./outside-reads.ts";

/** The grants that say where a command may read: with them, a `cd` out of the project can be part of a read-only line. */
export type ReadAccess = PathContext & { outsideReadsAllowed?: boolean };

/**
 * The repository git uses in `dir`, when this session may read all of it: the project's own, or one whose root needs
 * no answer to read (ADR 0004). The root is judged, not `dir`: git shows the whole repository from any directory. A
 * repository nested in the project is another one, and keeps asking.
 */
function readableRepo(dir: string, ctx: ReadAccess & { cwd: string }, scratch: Scratch | undefined): string | undefined {
	const root = gitRepoRootOf(dir);
	if (root === undefined || root === gitRepoRootOf(ctx.cwd)) return root;
	if (isInProject(root, ctx.cwd)) return undefined;
	const readable =
		ctx.outsideReadsAllowed === true || !isOutsideCwdRead(root, ctx) || (scratch !== undefined && isInsideScratch(root, scratch));
	return readable ? root : undefined;
}

/** Where `git [-C <dir>]… <sub>` works when it starts in `dir`; undefined for any other global option. */
function gitWorksIn(argv: readonly string[], dir: string | undefined): string | undefined {
	let at = dir;
	for (let i = 1; i < argv.length && (argv[i] ?? "").startsWith("-"); i++) {
		if (argv[i] === "--no-pager" || argv[i] === "--no-optional-locks") continue;
		const target = argv[++i];
		if (argv[i - 1] !== "-C" || target === undefined || at === undefined || /[$`*?[{]/.test(target) || otherUserTilde(target))
			return undefined;
		at = resolvePath(expandHome(target, homedir(), at), at);
	}
	return at;
}

/**
 * The segments with `git -C <repo> <sub>` as `git <sub>` where that repository may be read, to judge whether the line
 * only reads. Not for rule coverage: a remembered git rule never applies in a repository allowed for reading only.
 */
export function gitReadsAsPlain(segments: readonly Segment[], ctx: ReadAccess & { cwd: string }, scratch: Scratch | undefined): Segment[] {
	const dirs = segmentDirs([...segments], ctx.cwd);
	return segments.map((segment, k) => {
		const stripped = stripPrefixes(segment.argv, segment.globs, true);
		const argv = canonicalize(stripped?.argv ?? []);
		if (stripped === null || basename(argv[0] ?? "") !== "git") return segment;
		const [dir] = dirs[k] ?? [];
		const at = gitWorksIn(argv, dir);
		const repo = at === undefined ? undefined : readableRepo(at, ctx, scratch);
		const globs = stripped.globs.slice(stripped.argv.length - argv.length);
		const start = repo === undefined ? undefined : gitSubcommandStart(argv, globs, dir, ctx.cwd, [repo]);
		return start === undefined ? segment : { argv: [argv[0] ?? "", ...argv.slice(start)], globs: [false, ...globs.slice(start)] };
	});
}

/** Commands that only read, and load no config or code from the directory they run in (git, gh, npm and yarn do). */
const CWD_NEUTRAL = new Set([
	...["cat", "head", "tail", "wc", "file", "stat", "diff", "cmp", "nl", "od", "xxd", ...CHECKSUM_COMMANDS],
	...["sort", "uniq", "cut", "tr", "column", "jq", "sed", "find", "fd", "grep", "rg", "ls", "pwd", "tree", "du", "df"],
	...[
		"basename",
		"dirname",
		"realpath",
		"readlink",
		"echo",
		"printf",
		"true",
		"false",
		"test",
		"[",
		"which",
		"type",
		"uname",
		"whoami",
		"id",
		"uptime",
		"date",
	],
	...AWK_COMMANDS,
]);

/** The rtk subcommands of its own that list, search and print files. */
const RTK_FILE_READERS = new Set(["ls", "tree", "read", "grep", "rg", "find", "wc"]);

/**
 * True when every `cd` of the line surely lands in a directory this session may read, and every command after the
 * first one only reads: no `cd` in a pipe, and none that a failed command can skip before a `;`. What a command
 * names there must be readable too, so a link or a `--flag=name` that leads elsewhere keeps asking. This only lifts
 * the `cd` blocker of the read-only verdict: rule coverage and the hazard checks never see it.
 */
export function readsWhereItLands(command: string, ctx: ReadAccess & { cwd: string }, scratch: Scratch | undefined): boolean {
	const tokens = lexLine(command);
	if (tokens === null) return false;
	// the same path is judged once: a long line names few
	const judged = new Map<string, boolean>();
	const readable = (path: string): boolean => {
		const known =
			judged.get(path) ??
			(ctx.outsideReadsAllowed === true ||
				!lstatOk(path) ||
				!isOutsideCwdRead(path, ctx) ||
				(scratch !== undefined && isInsideScratch(path, scratch)));
		judged.set(path, known);
		return known;
	};
	let dir = ctx.cwd;
	let moved = false;
	let argv: string[] = [];
	let before = "";
	/** A command that may fail stands before this point of the `&&` chain; a `cd` after one may be skipped. */
	let mayStop = false;
	let skippable = false;
	for (const token of [...tokens, { op: "" }]) {
		if ("redirect" in token) continue;
		if ("word" in token) {
			argv.push(token.word);
			continue;
		}
		const { op } = token;
		if (argv.length === 0) {
			// a newline after `&&` or `|` continues it, and one may end the line
			if (op === ";" || op === "") continue;
			return false;
		}
		if (op !== "&&" && op !== "|" && op !== "" && op !== ";") return false;
		if (argv[0] === "cd") {
			const [, target = ""] = argv;
			if (argv.length !== 2 || before === "|" || op === "|" || target === "" || target.startsWith("-") || otherUserTilde(target))
				return false;
			const path = expandHome(target, homedir(), dir);
			if (/[$*?[{`]/.test(path) || climbsThroughLink(path, dir)) return false;
			dir = resolve(dir, path);
			if (!canEnter(dir) || !readable(dir)) return false;
			moved = true;
			skippable ||= mayStop;
		} else {
			if (moved && !readsOnlyThere(argv, dir, readable, (at) => readableRepo(at, ctx, scratch) !== undefined)) return false;
			mayStop = true;
		}
		if (op === ";") {
			if (skippable && tokens.at(-1) !== token) return false;
			mayStop = false;
		}
		argv = [];
		before = op;
	}
	return moved;
}

/** A command that behaves the same in any directory, or git in a repository that may be read, naming nothing there that may not be. */
function readsOnlyThere(
	argv: readonly string[],
	dir: string,
	readable: (path: string) => boolean,
	readableGit: (dir: string) => boolean,
): boolean {
	const stripped = stripPrefixes(
		[...argv],
		argv.map(() => false),
		true,
	);
	const [root, ...args] = canonicalize(stripped?.argv ?? []);
	if (root === undefined) return false;
	if (root === "git") {
		const at = gitWorksIn([root, ...args], dir);
		if (at === undefined || !readableGit(at)) return false;
	} else if (root === "rtk" ? !RTK_FILE_READERS.has(args.find((a) => !RTK_DISPLAY_FLAGS.test(a)) ?? "") : !CWD_NEUTRAL.has(root))
		return false;
	if (NON_READING_COMMANDS.has(root)) return true;
	return args.every((arg) => {
		// the value of `--flag=name` and of `-fname` is a name too
		const names = arg.startsWith("-") ? [arg.slice(arg.indexOf("=") + 1), arg.slice(2)] : [arg];
		return names.every((name) => {
			if (name === "") return true;
			return readable(resolvePath(expandHome(name, homedir(), dir), dir));
		});
	});
}

/** The commands a line with heredoc or here-string data may hold: they read stdin as data, or not at all. */
const DATA_LINE = new Set([
	"wc",
	"cat",
	"head",
	"tail",
	"grep",
	"cut",
	"tr",
	"sort",
	"uniq",
	"echo",
	"printf",
	"cd",
	"ls",
	"pwd",
	"true",
	"false",
]);

/**
 * True when no command of the line can take a name, a pattern file or code from stdin: only DATA_LINE commands (no
 * `xargs`, shell, interpreter, `tee` or `tar`), no `--files0-from` (any abbreviation) and no `grep -f`.
 */
export function dataLine(segments: readonly Segment[]): boolean {
	return segments.every((segment) => {
		const [root = "", ...args] = canonicalize(segment.argv);
		if (!DATA_LINE.has(root)) return false;
		if ((root === "wc" || root === "sort") && args.some((a) => a.startsWith("--f"))) return false;
		return !(root === "grep" && args.some((a) => /^-[^-]*f|^--fil/.test(a)));
	});
}

/**
 * The line without its here-strings and heredocs, when every one is plain data: a single-quoted here-string or one
 * without `$` and backticks, a heredoc with a quoted delimiter, or (not `<<-`) a body without `$`, backticks and
 * backslashes.
 * undefined when there is none, or the line is not read with confidence. A `<` redirect stays, so it is still refused.
 */
export function stripDataFeeds(command: string): string | undefined {
	if (!command.includes("<<") || /\r/.test(command)) return undefined;
	let out = "";
	let quote = "";
	let found = false;
	const pending: Array<{ delimiter: string; stripTabs: boolean; quoted: boolean }> = [];
	let i = 0;
	while (i < command.length) {
		const ch = command[i] ?? "";
		if (quote !== "'" && (ch === "`" || (ch === "$" && command[i + 1] === "("))) return undefined;
		if (ch === "\\" && quote !== "'") {
			out += command.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (quote !== "") {
			// the hazard checks' heredoc reader does not follow quotes: a quoted `<<` would mislead it
			if (command.startsWith("<<", i)) return undefined;
			if (ch === quote) quote = "";
			out += ch;
			i++;
			continue;
		}
		// `$'…'` has its own escapes, and `${…}` may hold a `<<` that is no operator
		if (ch === "$" && (command[i + 1] === "'" || command[i + 1] === "{")) return undefined;
		if (ch === "(" || ch === ")") return undefined;
		if (ch === "'" || ch === '"') {
			quote = ch;
			out += ch;
			i++;
			continue;
		}
		if (ch === "#" && (i === 0 || " \t\n;&|".includes(command[i - 1] ?? ""))) {
			const end = command.indexOf("\n", i);
			if (command.slice(i, end === -1 ? command.length : end).includes("<<")) return undefined;
			i = end === -1 ? command.length : end;
			continue;
		}
		if (command.startsWith("<<<", i)) {
			const word = /^<<<[ \t]*('[^']*'|"[^"$`\\]*"|[^\s;&|<>()$`'"\\]+)(?=$|[\s;&|<>])/.exec(command.slice(i));
			if (word === null || word[1]?.includes("<<")) return undefined;
			out += " ";
			i += word[0].length;
			found = true;
			continue;
		}
		if (command.startsWith("<<", i)) {
			const op = /^<<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|\\([A-Za-z_]\w*)|([A-Za-z_]\w*))(?=$|[ \t\n;&|<>])/.exec(
				command.slice(i),
			);
			// as for scratch heredocs, `<<-` needs a quoted delimiter
			if (op === null || (op[1] === "-" && op[5] !== undefined)) return undefined;
			pending.push({ delimiter: op[2] ?? op[3] ?? op[4] ?? op[5] ?? "", stripTabs: op[1] === "-", quoted: op[5] === undefined });
			out += " ";
			i += op[0].length;
			found = true;
			continue;
		}
		out += ch;
		i++;
		if (ch !== "\n") continue;
		for (const { delimiter, stripTabs, quoted } of pending.splice(0)) {
			let closed = false;
			while (!closed && i < command.length) {
				const end = command.indexOf("\n", i);
				const line = command.slice(i, end === -1 ? command.length : end);
				i = end === -1 ? command.length : end + 1;
				closed = (stripTabs ? line.replace(/^\t+/, "") : line) === delimiter;
				if (!closed && (line.includes("<<<") || (!quoted && /[$`\\]/.test(line)))) return undefined;
			}
			if (!closed) return undefined;
		}
	}
	return found && quote === "" && pending.length === 0 ? out.trim() : undefined;
}

/**
 * The hazard checks read a line with a heredoc more loosely (looseUnits), so before such a line counts as
 * read-only they are asked about the line without its data too. This can only keep a line asking.
 */
export function hidesHazard(bare: string, ctx: ReadAccess & { cwd: string }): boolean {
	return (
		isSecretCommand(bare, ctx) ||
		(ctx.outsideReadsAllowed !== true && outsideCwdReadPaths(bare, ctx).length > 0) ||
		secretSearchHits(bare, ctx).length > 0
	);
}

/**
 * The case CD_GIT_REASON names: the line changes directory and git then runs in another repository (see
 * gitRunsInOtherRepo). A `-C` left after normalization is gitBlocker's reason, not this one.
 */
export function gitInOtherRepoAfterCd(
	segments: readonly Segment[],
	normalized: Segment[],
	cwd: string | undefined,
	gitRepos?: readonly string[],
): boolean {
	const changesDir = segments.some((s) => DIR_CHANGERS.has(basename(rootOf(s) ?? "")));
	return cwd !== undefined && changesDir && gitRunsInOtherRepo(normalized, cwd, false, gitRepos);
}

export const CD_GIT_REASON =
	"`cd` into another repository or outside the working directory combined with git (that repo's config and hooks would run)";
