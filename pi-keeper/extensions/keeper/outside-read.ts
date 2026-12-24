/**
 * Whether an outside read may run without an answer (AGENT-2, docs/adr/0011-agentic-mode.md). Not the "allow all
 * outside reads" grant: that one skips every outside check, so a search or an archive of `~/.config` would run.
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { expandGlob } from "../bash/glob.ts";
import { globDirectory, outsideCwdReadPaths } from "../bash/outside-reads.ts";
import { QUOTED, READS_INPUT, reachOfLine } from "../bash/listing.ts";
import { FIND_EXEC, lexLine } from "../bash/lexer.ts";
import { expandHome, gitRepoRootOf, resolvePath } from "../bash/paths.ts";
import { extractStdinFeeds } from "../bash/prefix.ts";
import { scanUnits, type PathContext } from "../bash/scan.ts";
import { isTrackedFile, secretFilesUnder } from "../bash/search.ts";
import { isReadOnlyCommand } from "../bash/verdict.ts";
import { DIR_CHANGERS } from "../bash/walk.ts";
import { PYTHON_WORD } from "../program/loose.ts";
import { type ToolCall, commandOf, pathOf } from "../rules/calls.ts";
import { readGrantDirsOf } from "./shared.ts";

/** Commands that print or list what they read and stay out of dependency folders and links. Any other may copy the whole tree. */
const PLAIN_READERS = new Set(
	"cat head tail less more nl wc ls tree stat file du find fd fdfind rg grep egrep fgrep sed awk sort uniq cut tr diff cmp comm jq yq column xxd od hexdump strings cd echo printf true test [ rtk".split(
		" ",
	),
);
/** A search told to enter dependency folders or follow links, or a `find` that hands what it finds to another command. */
const GOES_FURTHER = /(^|\s)(-[a-zA-Z]*[rRLu]|--recursive|--unrestricted|--no-ignore|--follow|--dereference|-exec(dir)?|-ok(dir)?)\b/;
const GIT_COPIES = new Set(["archive", "bundle", "clone"]);

function readsPlainly(unit: readonly string[]): boolean {
	const name = basename(unit[0] ?? "");
	return PLAIN_READERS.has(name) || (name === "git" && !unit.some((word) => GIT_COPIES.has(word)));
}

/** Commands that copy or unpack what they read, and the options that make them start another program. */
const COPIERS: Record<string, RegExp | undefined> = {
	base64: undefined,
	tee: undefined,
	tar: /^-?[a-zA-Z]*[IF]|^--(use|to-c|check|info|new|rsh|rmt)/,
	zip: /^-[a-zA-Z]*T|^--(unz|test)/,
	unzip: undefined,
};
const GIT_READS = new Set(
	"log show diff status blame grep ls-files ls-tree cat-file rev-parse rev-list shortlog describe branch tag remote archive bundle clone apply".split(
		" ",
	),
);
/** Git options that name a program: `-c core.pager=…`, `--exec-path`. */
const GIT_RUNS = /^(-c|-u|--config-env|--exec-path|--ext-diff|--textconv|--upload-pack|--open-files-in-pager|-O)/;
/** Words of a loop or a branch: what they run is a command of its own. */
const KEYWORDS = new Set("for select case esac in do done then else fi while until { } ( ) read break continue exit".split(" "));
const quoted = (unit: readonly string[]): string => unit.map((word) => `'${word.replace(/'/g, "'\\''")}'`).join(" ");
const findRuns = (unit: readonly string[]): boolean => basename(unit[0] ?? "") === "find" && unit.some((word) => FIND_EXEC.has(word));

/** The command only prints, lists or copies what it reads. */
function onlyReads(unit: readonly string[], cwd: string): boolean {
	const [root = "", ...args] = unit;
	const name = basename(root);
	if (KEYWORDS.has(name) || DIR_CHANGERS.has(name)) return true;
	if (Object.hasOwn(COPIERS, name)) return !args.some((arg, i) => (i === 0 || arg.startsWith("-")) && COPIERS[name]?.test(arg));
	if (name === "git") {
		return (
			!args.some((arg) => GIT_RUNS.test(arg)) && GIT_READS.has(args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-C") ?? "")
		);
	}
	// what `-exec` runs is judged as a command of its own
	if (findRuns(unit)) return !args.some((arg) => /^-(delete|fprint|fls)/.test(arg));
	return isReadOnlyCommand(quoted(unit), cwd);
}

/** The words up to python's `-c` or script file. After them comes data for a script that the python rules read. */
function pythonScript(unit: readonly string[]): readonly string[] | undefined {
	if (!PYTHON_WORD.test(unit[0] ?? "")) return undefined;
	const at = unit.findIndex((word, i) => i > 0 && !/^-[uBIEsSq]+$/.test(word));
	const word = unit[at];
	return word === undefined || (word.startsWith("-") && word !== "-c") ? undefined : unit.slice(0, at + 1);
}

/**
 * The first command that may run, load or send off a file from outside the project (`bash ~/x.sh`, `make -f`,
 * `cat ~/x.sh | sh`): nobody has read that file. A command that names nothing outside may stand beside a read, unless
 * the line could hand it the file: by a pipe, `<`, a `cd`, a substitution or `find -exec`.
 */
function usesOutsideFile(command: string, paths: PathContext): string | undefined {
	const { text } = extractStdinFeeds(command);
	const tokens = lexLine(text);
	const units = scanUnits(command);
	const moves = units.some((unit) => DIR_CHANGERS.has(basename(unit[0] ?? "")));
	const handsOver =
		tokens === null ||
		READS_INPUT.test(text.replace(QUOTED, "")) ||
		tokens.some((token) => "op" in token && token.op === "|") ||
		units.some(findRuns);
	return units.find((unit) => {
		if (onlyReads(unit, paths.cwd)) return false;
		const script = pythonScript(unit);
		const own = script ?? unit;
		if (own.some((word) => /^\$/.test(word)) || outsideCwdReadPaths(quoted(own), paths).length > 0) return true;
		return script === undefined ? moves || handsOver : moves && script.at(-1) !== "-c";
	})?.[0];
}

const isDirectory = (path: string): boolean => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

/** The call only shows file names: no secret can come out of it, wherever it looks. */
export function listsNames(call: ToolCall): boolean {
	return call.toolName === "bash" ? reachOfLine(commandOf(call.input)) === "names" : call.toolName === "ls" || call.toolName === "find";
}

const bash = (command: string): ToolCall => ({ toolName: "bash", input: { command } });

/**
 * The directories an outside read may be granted for this one judgement, or why it must not run unasked. `effects` is
 * what the inline code and python scripts of a command visibly do, as shell lines.
 */
export function outsideRead(call: ToolCall, effects: readonly string[], paths: PathContext): { dirs: string[] } | { why: string } {
	const calls = call.toolName === "bash" ? [call, ...effects.map(bash)] : [call];
	const dirs = new Set<string>();
	for (const each of calls) {
		if (each.toolName === "bash") {
			const command = commandOf(each.input);
			const user = usesOutsideFile(command, paths);
			if (user !== undefined) return { why: `\`${user}\` may run or pass on a file from outside the project, which nobody has read.` };
			if (outsideCwdReadPaths(command, paths).length === 0) continue;
		}
		const named = readGrantDirsOf(each, paths);
		if (named === undefined) return { why: "Reads home, a directory above it, or a file directly in home." };
		const secret = secretUnderRead(each, paths);
		if (secret !== undefined) return { why: secret };
		for (const dir of named) dirs.add(dir);
	}
	return dirs.size === 0 ? { why: "Reads outside the project, but which file it reads can't be named." } : { dirs: [...dirs] };
}

/** Why the read must not run unasked: a secret under a directory it reads, or one too large to check. Undefined when it may. */
function secretUnderRead(call: ToolCall, paths: PathContext): string | undefined {
	const command = call.toolName === "bash" ? commandOf(call.input) : undefined;
	const targets = command === undefined ? [pathOf(call.input)] : outsideCwdReadPaths(command, paths);
	const reach = command === undefined ? "tree" : reachOfLine(command);
	// only the files it names, and the secret rules judged those
	if (reach === "names" || reach === "files") return undefined;
	const copies = command !== undefined && (GOES_FURTHER.test(command) || !scanUnits(command).every(readsPlainly));
	for (const target of targets) {
		const path = resolvePath(expandHome(target, homedir(), paths.cwd), paths.cwd);
		const above = command === undefined || existsSync(path) ? undefined : globDirectory(path);
		const read = above === undefined ? [path] : (expandGlob(path, paths.cwd) ?? [above]);
		for (const at of read.filter(isDirectory)) {
			// git reads the whole repository, from any directory of it
			const dir = reach === "git" ? (gitRepoRootOf(at) ?? at) : at;
			const everything = { recursive: true, unrestricted: true, roots: [dir], includes: [], excludes: [], excludeDirs: [] };
			const { secrets, limit } = secretFilesUnder(dir, paths, everything, copies);
			// the walk stops at three: then the rest is unknown, and git may track one of them
			if (reach === "git" && secrets.length < 3 && !limit && !secrets.some(isTrackedFile)) continue;
			if (secrets[0] !== undefined) return `Reads \`${dir}\`, which holds the secret file \`${secrets[0]}\`.`;
			if (limit) return `Reads \`${dir}\`, which is too large to check for secret files.`;
		}
	}
	return undefined;
}
