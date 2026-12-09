/**
 * The context lines: the git branch and today's date, appended to the mode
 * message and to a child's rules message (keeper/mode-view.ts, currentDelivery)
 * so the model knows both without spending a bash call on `git` or `date`.
 *
 * Read from files, never from a spawned process: `.git/HEAD` for the branch (a
 * `gitdir:` file for a linked worktree, whose shared refs live behind its
 * `commondir`), `refs/remotes/origin/HEAD` for the default branch. Anything
 * missing or unreadable means the part is left out, not guessed: the goal is
 * fewer calls, and a wrong default branch is worse than none.
 *
 * Only facts that change rarely are named (branch, default branch, local date),
 * so the delivery fingerprint that carries them re-sends at most once per
 * change. A dirty flag or a status would re-send on most turns and is left out
 * on purpose. The date is local and has no time: it changes at most once a day.
 *
 * Free of pi types so it is testable (like rules-line.ts). Batch 4 (branch as a
 * policy input) reuses readGitState. Locked by tests/unit/context-line.test.ts.
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readCappedText } from "./secure-file.ts";

/** What the git line states: the checkout's HEAD, plus the default branch when it is known. */
export interface GitState {
	readonly head: "branch" | "detached";
	/** The branch name, or the short sha of a detached HEAD. */
	readonly name: string;
	readonly defaultBranch?: string;
}

/** A git metadata file is a line or two; anything larger is not one. */
const MAX_GIT_FILE_BYTES = 4096;

/**
 * A git metadata file's text, or undefined. The files come from whatever tree the session runs in — an extracted
 * archive can carry any `.git` — so they are read like the mailbox's: regular files only (a FIFO, a device or a
 * symlink to one is refused, never read), capped (secure-file.ts readCappedText).
 */
function readText(file: string): string | undefined {
	try {
		return readCappedText(file, MAX_GIT_FILE_BYTES);
	} catch {
		return undefined;
	}
}

/**
 * True for a branch name git itself could have written (the rules of `git check-ref-format`, kept strict): no
 * space, control or bidi character, none of `~^:?*[\`, no `..` or `@{`, no component that starts with `.` or ends
 * with `.lock`, no leading `-`, and short. Anything else is left out, not repeated to the model: the text lands in
 * the mode message the contract says to trust, so a crafted HEAD must not put words there. A reftable repo's
 * HEAD names the placeholder `.invalid`, which this refuses too.
 */
export function isPlausibleBranch(name: string): boolean {
	if (name.length === 0 || name.length > 255) return false;
	if (
		/[\u0000-\u0020\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff~^:?*[\\]/.test(name) ||
		name.includes("..") ||
		name.includes("@{")
	)
		return false;
	if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
	return name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** The gitdir at `root`: its `.git` directory, or the gitdir a worktree's `.git` file names. */
function gitDirAt(root: string): string | undefined {
	const marker = join(root, ".git");
	try {
		if (statSync(marker).isDirectory()) return marker;
		if (!statSync(marker).isFile()) return undefined;
	} catch {
		return undefined;
	}
	const m = /^gitdir:\s*(.+)\s*$/m.exec(readText(marker) ?? "");
	return m === null ? undefined : resolve(root, m[1].trim());
}

/** The dir a linked worktree shares its refs with (`<main>/.git` behind a `commondir` file), else undefined. */
function commonDir(gitDir: string): string | undefined {
	if (!/(?:^|[\\/])\.git[\\/]worktrees[\\/][^\\/]+$/.test(gitDir)) return undefined;
	const line = readText(join(gitDir, "commondir"));
	return line === undefined || line.trim() === "" ? undefined : resolve(gitDir, line.trim());
}

/** The default branch from `refs/remotes/origin/HEAD`, or undefined when it is missing or not a symbolic ref. */
function defaultBranch(gitDir: string): string | undefined {
	const line = readText(join(commonDir(gitDir) ?? gitDir, "refs", "remotes", "origin", "HEAD"));
	if (line === undefined) return undefined;
	const m = /^ref: refs\/remotes\/origin\/(\S+)\s*$/.exec(line);
	return m === null || !isPlausibleBranch(m[1]) ? undefined : m[1];
}

/**
 * The repo state at `cwd`, or undefined when there is none to state. The walk up
 * stops at the first `.git` it finds — readable or not — and never crosses the
 * home directory: a dotfiles repo in `$HOME` is no project (child-cwd.ts refuses
 * the same). An unreadable or malformed `.git` means no git line, never an error.
 */
export function readGitState(cwd: string, home: string = homedir()): GitState | undefined {
	const homeRoot = resolve(home);
	for (let dir = resolve(cwd); ; ) {
		if (dir === homeRoot) return undefined;
		if (existsSync(join(dir, ".git"))) {
			const gitDir = gitDirAt(dir);
			if (gitDir === undefined) return undefined;
			const head = (readText(join(gitDir, "HEAD")) ?? "").trim();
			const ref = /^ref: refs\/heads\/(.+)$/.exec(head);
			const def = defaultBranch(gitDir);
			const withDefault = <T extends { head: "branch" | "detached"; name: string }>(state: T): GitState =>
				def === undefined ? state : { ...state, defaultBranch: def };
			if (ref !== null) return isPlausibleBranch(ref[1]) ? withDefault({ head: "branch", name: ref[1] }) : undefined;
			if (/^[0-9a-f]{40}$/i.test(head)) return withDefault({ head: "detached", name: head.slice(0, 7) });
			return undefined;
		}
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/** The git line, e.g. `Git: branch feat-x (default: main)`; the default part is left out when unknown. */
export function gitLine(state: GitState): string {
	const head = state.head === "branch" ? `branch ${state.name}` : `detached HEAD at ${state.name}`;
	return `Git: ${head}${state.defaultBranch === undefined ? "" : ` (default: ${state.defaultBranch})`}`;
}

/** The date line: the local date and the IANA zone, no time, so it changes at most once a day. */
export function todayLine(now: Date = new Date()): string {
	const date = `${now.getFullYear()}-${`${now.getMonth() + 1}`.padStart(2, "0")}-${`${now.getDate()}`.padStart(2, "0")}`;
	return `Today: ${date} (${Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC"})`;
}

/** The context lines for the session at `cwd`: the git line when there is a repo, then the date line. */
export function contextBlock(cwd: string, now: Date = new Date(), home: string = homedir()): string {
	const state = readGitState(cwd, home);
	return [state === undefined ? "" : gitLine(state), todayLine(now)].filter((part) => part !== "").join("\n");
}
