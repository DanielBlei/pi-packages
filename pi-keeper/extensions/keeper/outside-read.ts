/**
 * Whether an outside read may run without an answer (AGENT-2, docs/adr/0011-agentic-mode.md). Not the "allow all
 * outside reads" grant: that one skips every outside check, so a search or an archive of `~/.config` would run.
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { expandGlob } from "../bash/glob.ts";
import { globDirectory, outsideCwdReadPaths } from "../bash/outside-reads.ts";
import { reachOfLine } from "../bash/listing.ts";
import { expandHome, gitRepoRootOf, resolvePath } from "../bash/paths.ts";
import { scanUnits, type PathContext } from "../bash/scan.ts";
import { isTrackedFile, secretFilesUnder } from "../bash/search.ts";
import { type ToolCall, commandOf, pathOf } from "../rules/calls.ts";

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

/** Why the read must not run unasked: a secret under a directory it reads, or one too large to check. Undefined when it may. */
export function secretUnderRead(call: ToolCall, paths: PathContext): string | undefined {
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
