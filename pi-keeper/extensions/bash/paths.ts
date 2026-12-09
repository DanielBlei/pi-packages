import { chmodSync, existsSync, lstatSync, mkdtempSync, readlinkSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
	COMMAND_ARITY,
	MULTI_COMMAND_TOOLS,
	NEVER_REMEMBER,
	REMOVAL_SUBCOMMANDS,
	RTK_DISPLAY_FLAGS,
	RTK_PROXY_COMMANDS,
	RTK_RUNNERS,
} from "../modes/command-names.ts";
import { PROTECTED_DIRS, PROTECTED_FILES, SECRET_FILE_PATTERNS, SECRET_HOME_PATHS } from "../modes/protected-paths.ts";
import type { PathContext } from "./scan.ts";

/** Longer commands are never read-only (too long to classify with confidence). */
export const MAX_COMMAND_LENGTH = 10_000;

/**
 * One simple command: its words and whether each may expand into several
 * words (unquoted glob, brace, or `$` expansion).
 */
export interface Segment {
	argv: string[];
	globs: boolean[];
}

/**
 * The real command behind an rtk invocation: `rtk git add` → `git add`,
 * `rtk -vv proxy git push` → `git push`. Only strips `rtk` for 1:1 proxies
 * (RTK_PROXY_COMMANDS) and `rtk proxy`, and only past display-only global
 * flags (RTK_DISPLAY_FLAGS); anything else (`rtk read`, `rtk run`,
 * `rtk test cmd`, an unknown flag) keeps its rtk form, so rules for it stay
 * rtk-specific. The result is always a suffix of `argv`.
 */
export function canonicalize(argv: readonly string[]): string[] {
	const [root, ...args] = argv;
	if (root === undefined || basename(root) !== "rtk") return [...argv];
	let i = 0;
	while (i < args.length && RTK_DISPLAY_FLAGS.test(args[i])) i++;
	const sub = args[i];
	if (sub === undefined || sub.startsWith("-")) return [...argv];
	if (sub === "proxy") return args.length > i + 1 ? canonicalize(args.slice(i + 1)) : [...argv];
	return RTK_PROXY_COMMANDS.has(sub) ? args.slice(i) : [...argv];
}

/** True when `path` exists as a link, even a dangling one (existsSync follows it). */
export function lstatOk(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/** A removal (`rm`, `git rm`, `rtk proxy rm`): always asks, never remembered. */
export function isRemoval(command: string[]): boolean {
	const argv = canonicalize(command);
	const [root, ...args] = argv;
	if (root === undefined) return false;
	const name = basename(root);
	if (NEVER_REMEMBER.has(name)) return true;
	if (name === "rtk") {
		const inner = args.slice(args.findIndex((a) => !a.startsWith("-"))); // past rtk global flags
		return args.some((a) => !a.startsWith("-")) && isRemoval(RTK_RUNNERS.has(inner[0] ?? "") ? inner.slice(1) : inner);
	}
	if (!MULTI_COMMAND_TOOLS.has(name) && !Object.hasOwn(COMMAND_ARITY, name)) return false;
	// first subcommand positions, past global flags (`git -C . rm`, `docker container rm`)
	return args
		.filter((a) => !a.startsWith("-"))
		.slice(0, 3)
		.some((a) => NEVER_REMEMBER.has(a) || REMOVAL_SUBCOMMANDS.has(a));
}

/**
 * The git repository a run in `dir` belongs to: the realpath of `dir`, or of
 * its nearest ancestor holding `.git`. Undefined when `dir` can't be resolved,
 * no ancestor holds `.git`, or that root is too broad to grant: "/", the home
 * dir or one of its ancestors (the same bar as readGrantDir).
 */
export function gitRepoRootOf(dir: string): string | undefined {
	let current: string;
	try {
		current = realpathSync(dir);
	} catch {
		return undefined;
	}
	while (!existsSync(join(current, ".git"))) {
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
	const home = realpathLoose(homedir());
	if (current === dirname(current) || isInside(home, current)) return undefined;
	return current;
}

/** realpath, resolving the nearest existing ancestor when `path` doesn't exist. */
export function realpathLoose(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(realpathLoose(parent), basename(path));
	}
}

/**
 * Expands a leading `~`, `$HOME` or `${HOME}` (each followed by `/` or the end)
 * to the home dir, so `$HOME/.aws/credentials` is judged like `~/.aws/credentials`.
 * With `pwd`, a leading `$PWD` or `${PWD}` expands to it the same way (the
 * command's cwd); `${PWD:-x}` is left as it is. `~<this user>` is the home
 * dir and `~+` the cwd; any other `~name` and `~-` become an absolute path
 * that is never inside a project, so they are judged as outside.
 */
export function expandHome(path: string, home = homedir(), pwd?: string): string {
	const prefix = /^(?:~|\$\{HOME\}|\$HOME)(?=\/|$)/.exec(path);
	if (prefix !== null) return home + path.slice(prefix[0].length);
	if (pwd !== undefined) {
		const dir = /^(?:\$\{PWD\}|\$PWD)(?=\/|$)/.exec(path);
		if (dir !== null) return pwd + path.slice(dir[0].length);
	}
	const tilde = /^~([^/]*)(?=\/|$)/.exec(path);
	if (tilde !== null) {
		const name = tilde[1] ?? "";
		if (name === currentUser()) return home + path.slice(tilde[0].length);
		if (name === "+" && pwd !== undefined) return pwd + path.slice(tilde[0].length);
		return `/${path}`;
	}
	return path;
}

/** The current account's name, or undefined when the system has no account entry for it. */
function currentUser(): string | undefined {
	try {
		return userInfo().username;
	} catch {
		return undefined;
	}
}

/** True for `~name` or `~-` naming an account other than the current one (the shell looks it up, so it is never the project). */
export function otherUserTilde(word: string): boolean {
	const tilde = /^~([^/]*)(?=\/|$)/.exec(word);
	const name = tilde?.[1] ?? "";
	return tilde !== null && name !== "" && name !== "+" && name !== currentUser();
}

export function resolvePath(path: string, cwd: string): string {
	return resolve(cwd, expandHome(path, homedir(), cwd));
}

export function isInside(path: string, dir: string): boolean {
	return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

/**
 * What a call may write without asking. A string is the session's own scratch dir only. The object adds every
 * trusted `/tmp/pi-keeper-*` dir (default and auto mode), for writing: removals stay with the own dir.
 */
export interface SharedScratch {
	own: string | undefined;
	shared: true;
}

export type Scratch = string | SharedScratch;

export function scratchOf(ctx: { cwd: string; scratchDir?: string; sharedScratch?: boolean }): Scratch | undefined {
	// a session whose project is itself under a `pi-keeper-*` dir shares none: its files are a project, not scratch
	return ctx.sharedScratch === true && !isKeeperTempPath(ctx.cwd) ? { own: ctx.scratchDir, shared: true } : ctx.scratchDir;
}

export function ownScratch(scratch: Scratch | undefined): string | undefined {
	return typeof scratch === "object" ? scratch.own : scratch;
}

/** The temp dirs a `pi-keeper-*` dir may sit in, as written and resolved. */
function keeperBases(): string[] {
	return [...new Set(["/tmp", tmpdir()].flatMap((base) => [resolve(base), realpathLoose(resolve(base))]))];
}

/** The `<temp>/pi-keeper-<name>` dir `path` is or is inside, as written. */
function keeperRoot(path: string, bases: readonly string[]): string | undefined {
	const resolved = resolve(path);
	for (const base of bases) {
		if (!resolved.startsWith(base + sep)) continue;
		const name = resolved.slice(base.length + 1).split(sep)[0] ?? "";
		// `pi-keeper-pyan-*` is where the python analyzer itself runs
		if (name.startsWith("pi-keeper-") && !name.startsWith("pi-keeper-pyan-")) return join(base, name);
	}
	return undefined;
}

/**
 * True when `path`, as written or resolved, is under a `pi-keeper-*` temp dir, whatever the mode or owner. Used
 * to restrict: agents may write there unasked, so nothing found there is trusted to run or to be imported.
 */
export function isKeeperTempPath(path: string): boolean {
	const bases = keeperBases();
	return keeperRoot(path, bases) !== undefined || keeperRoot(realpathLoose(resolve(path)), bases) !== undefined;
}

export interface TempFs {
	bases: readonly string[];
	/** Undefined where the platform has no owners: nothing shared is trusted then. */
	uid: number | undefined;
	lstat: (path: string) => { uid: number; mode: number; nlink: number; isSymbolicLink(): boolean; isDirectory(): boolean };
}

/**
 * True when a write to `path` may go to a shared `pi-keeper-*` temp dir without asking: the dir is not made yet,
 * or it is a real directory of this user that no one else can write, and nothing from it down to `path` is a
 * symlink, another user's, or a file with a second name (a hard link). Protected names (`.git`, `.pi`, shell rc
 * files) are never shared: git, pi or a shell would run what is written there.
 */
export function isSharedScratchPath(
	path: string,
	fs: TempFs = { bases: keeperBases(), uid: process.getuid?.(), lstat: lstatSync },
): boolean {
	const resolved = resolve(path);
	const root = keeperRoot(resolved, fs.bases);
	if (root === undefined || fs.uid === undefined) return false;
	if (resolved !== root && isProtectedName(sep + relative(root, resolved))) return false;
	const steps = [root];
	for (const part of relative(root, resolved)
		.split(sep)
		.filter((p) => p !== ""))
		steps.push(join(steps[steps.length - 1] as string, part));
	for (const [k, step] of steps.entries()) {
		let st;
		try {
			st = fs.lstat(step);
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT";
		}
		if (st.isSymbolicLink() || st.uid !== fs.uid) return false;
		if (k === 0 && (!st.isDirectory() || (st.mode & 0o022) !== 0)) return false;
		if (!st.isDirectory() && st.nlink > 1) return false;
	}
	return true;
}

/** A file with a hard link elsewhere: writing it writes there too. */
export function hasSecondName(path: string): boolean {
	try {
		const st = lstatSync(path);
		return !st.isDirectory() && st.nlink > 1;
	} catch {
		return false;
	}
}

/**
 * True when `dir` is a `pi-keeper-*` temp dir a parent may explain a background child's ask with: a real
 * directory directly under a keeper temp base — never deeper, never the analyzer's `pi-keeper-pyan-*` — of
 * this user alone (their uid, no group or world write). It shapes the ask's reasons only, never a verdict
 * (keeper/remote-asks.ts), so a claim cannot widen what runs unasked.
 */
export function isClaimableScratchDir(
	dir: string,
	fs: TempFs = { bases: keeperBases(), uid: process.getuid?.(), lstat: lstatSync },
): boolean {
	if (fs.uid === undefined) return false;
	const resolved = resolve(dir);
	// any base counts, the longest first: a TMPDIR under a pi-keeper-* dir hides deeper bases from keeperRoot's first match
	if (exactClaimRoot(resolved, fs.bases) === undefined) return false;
	let st: { uid: number; mode: number; isSymbolicLink(): boolean; isDirectory(): boolean };
	try {
		st = fs.lstat(resolved);
	} catch {
		return false; // must already exist, unlike a shared dir a write may create
	}
	if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== fs.uid || (st.mode & 0o022) !== 0) return false;
	// no symlink in the path; a symlinked temp base (macOS /tmp) is in the bases list by its real name
	let real: string;
	try {
		real = realpathSync(resolved);
	} catch {
		return false;
	}
	return real === resolved || exactClaimRoot(real, fs.bases) !== undefined;
}

/** The base under which `resolved` is exactly one `pi-keeper-*` name (not pyan, nothing deeper); the longest wins. */
function exactClaimRoot(resolved: string, bases: readonly string[]): string | undefined {
	let best: string | undefined;
	for (const base of bases) {
		if (!resolved.startsWith(base + sep)) continue;
		const name = resolved.slice(base.length + 1).split(sep)[0] ?? "";
		if (!name.startsWith("pi-keeper-") || name.startsWith("pi-keeper-pyan-") || join(base, name) !== resolved) continue;
		if (best === undefined || base.length > best.length) best = base;
	}
	return best;
}

/** realpathLoose, but undefined when a component exists and cannot be resolved: a dangling or looping link. */
function realpathStrict(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		if (lstatOk(path)) return undefined;
		const parent = dirname(path);
		if (parent === path) return path;
		const real = realpathStrict(parent);
		return real === undefined ? undefined : join(real, basename(path));
	}
}

/**
 * True when `path` is the scratch dir or inside it, judged by realpath
 * (nearest existing ancestor, as crossesRepoBoundary does), so a symlink
 * in the scratch dir that points elsewhere, even at nothing, is not inside it.
 */
export function isInsideScratch(path: string, scratch: Scratch): boolean {
	const own = ownScratch(scratch);
	if (own !== undefined) {
		const real = realpathStrict(resolve(path));
		if (real !== undefined && isInside(real, realpathLoose(resolve(own))) && !hasSecondName(real)) return true;
	}
	return typeof scratch === "object" && isSharedScratchPath(path);
}

/** Inside the session's own scratch dir, and not the dir itself: what a removal may name unasked. */
export function isStrictlyInsideScratch(path: string, scratch: Scratch): boolean {
	const own = ownScratch(scratch);
	return own !== undefined && isInsideScratch(path, own) && realpathLoose(resolve(path)) !== realpathLoose(resolve(own));
}

/** True when a file tool's `target` (relative to cwd, `~` expanded) is inside the scratch dir. */
export function isScratchPath(target: string, ctx: PathContext): boolean {
	const scratch = scratchOf(ctx);
	return target !== "" && scratch !== undefined && isInsideScratch(resolvePath(target, ctx.cwd), scratch);
}

/**
 * The pi-subagents output artifact dir a target names, or undefined:
 * `<agent dir>/sessions/<session dir>/subagent-artifacts/outputs/<id>` for a
 * target at or under it. Only the agent dir's own sessions tree counts, and a
 * resolved `..` cannot leave it. Any child may use any artifact dir: the id
 * pi-subagents puts in the path is not the child's own run id, so it can't be
 * matched against the child.
 */
function artifactDirOf(target: string, ctx: PathContext): string | undefined {
	if (target === "" || ctx.agentDir === undefined) return undefined;
	const sessions = join(resolve(ctx.agentDir), "sessions");
	const resolved = resolvePath(target, ctx.cwd);
	if (!isInside(resolved, sessions) || resolved === sessions) return undefined;
	const parts = relative(sessions, resolved).split(sep);
	// <session dir>/subagent-artifacts/outputs/<id>[/...]
	if (parts.length < 4 || parts[1] !== "subagent-artifacts" || parts[2] !== "outputs") return undefined;
	return join(sessions, parts[0], parts[1], parts[2], parts[3]);
}

/**
 * True when `target` is a pi-subagents artifact dir (`.../outputs/<id>`) or
 * anything under it, judged by realpath, so a symlink inside the dir that
 * points elsewhere does not count. The dir itself counts: a child makes it
 * with `mkdir -p` before it writes its report into it.
 */
export function isInsideSubagentArtifactDir(target: string, ctx: PathContext): boolean {
	const artifactDir = artifactDirOf(target, ctx);
	if (artifactDir === undefined) return false;
	return isInside(realpathLoose(resolvePath(target, ctx.cwd)), realpathLoose(artifactDir));
}

/**
 * True when `target` is a file *in* a pi-subagents output artifact dir,
 * `<agent dir>/sessions/<session dir>/subagent-artifacts/outputs/<id>/<file>`:
 * where a child is told to write its report (`context.md`). The dir itself is
 * not a file (see isInsideSubagentArtifactDir).
 */
export function isSubagentArtifactPath(target: string, ctx: PathContext): boolean {
	const artifactDir = artifactDirOf(target, ctx);
	if (artifactDir === undefined) return false;
	const real = realpathLoose(resolvePath(target, ctx.cwd));
	const realDir = realpathLoose(artifactDir);
	return real !== realDir && isInside(real, realDir);
}

/**
 * True when `target` is the file a workflow child's `output` names, before that
 * file exists: `<agent dir>/sessions/<session dir>/subagent-artifacts/outputs/<id>/<file>`,
 * judged from the path text alone.
 *
 * A launch is checked before pi-subagents creates the run's artifact dir, so
 * `isSubagentArtifactPath` would see no file and no dir and refuse. A path that
 * does exist is judged by its realpath, as every other write, so a planted link
 * is not covered by the name.
 */
export function isSubagentOutputPath(target: string, ctx: PathContext): boolean {
	if (target === "" || ctx.agentDir === undefined) return false;
	const sessions = join(resolve(ctx.agentDir), "sessions");
	const resolved = resolvePath(target, ctx.cwd);
	if (!isInside(resolved, sessions) || resolved === sessions) return false;
	const parts = relative(sessions, resolved).split(sep);
	// <session dir>/subagent-artifacts/outputs/<id>/<file>[/...]: a file below the run's dir
	if (parts.length < 5 || parts[1] !== "subagent-artifacts" || parts[2] !== "outputs") return false;
	// a link in a part that exists (the sessions dir, the artifact dir) must not lead out: judge the
	// nearest existing ancestor by its realpath, as the file itself is judged once it exists
	if (!isInside(realpathLoose(resolved), realpathLoose(sessions))) return false;
	return existsSync(resolved) ? isSubagentArtifactPath(target, ctx) : true;
}

/** Create the per-session scratch dir: `<tmp>/pi-keeper-XXXXXX`, owner-only (0700). */
export function createScratchDir(base = tmpdir()): string {
	const dir = mkdtempSync(join(base, "pi-keeper-"));
	chmodSync(dir, 0o700);
	return dir;
}

/** The fs the scratch sweep needs, injectable for tests. */
export interface SweepFs {
	/** Undefined where the platform has no owners: nothing is swept then. */
	uid: number | undefined;
	lstat: (path: string) => { uid: number; mode: number; dev: number; mtimeMs: number; isSymbolicLink(): boolean; isDirectory(): boolean };
	readdir: (path: string) => readonly string[];
	rm: (path: string, options: { recursive: true; force: true }) => void;
}

/** Scratch dirs nothing used for this long are swept; most systems clear `/tmp` far sooner. */
export const SCRATCH_SWEEP_MAX_AGE_DAYS = 14;
/** A walk past this many entries counts as in use — kept forever, the safe direction. */
const SWEEP_WALK_CAP = 1000;
/**
 * The name createScratchDir gives a dir: `mkdtemp`'s six random letters and digits after `pi-keeper-`. The
 * analyzer's `pi-keeper-pyan-*`, a shared dir an agent made by hand and any other name are never swept.
 */
const SCRATCH_NAME = /^pi-keeper-[A-Za-z0-9]{6}$/;

/**
 * Delete this user's scratch dirs that nothing used for `maxAgeDays` days. Only what createScratchDir made is
 * swept: the `mkdtemp` name (SCRATCH_NAME) and mode 0700 — a shared `pi-keeper-*` dir an agent made (umask
 * 0755), the analyzer's `pi-keeper-pyan-*`, a symlink, a plain file and another user's dir are never touched. A
 * dir is in use when it or anything in it changed more recently: a session restores its dir with a fresh mtime,
 * and every prompt that names it refreshes the mtime again, so "used" means "prompted within the window". A dir
 * that holds a mount point (another device) is kept: `rm` would cross into it.
 */
export function sweepStaleScratchDirs(options: { bases?: readonly string[]; now?: number; maxAgeDays?: number; fs?: SweepFs } = {}): void {
	const {
		bases = keeperBases(),
		now = Date.now(),
		maxAgeDays = SCRATCH_SWEEP_MAX_AGE_DAYS,
		fs = { uid: process.getuid?.(), lstat: lstatSync, readdir: readdirSync, rm: rmSync },
	} = options;
	if (fs.uid === undefined) return;
	const cutoff = now - maxAgeDays * 86_400_000;
	for (const base of bases) {
		let names: readonly string[];
		try {
			names = fs.readdir(base);
		} catch {
			continue; // a base that cannot be read holds nothing to sweep
		}
		for (const name of names) {
			if (!SCRATCH_NAME.test(name)) continue;
			const dir = join(base, name);
			if (isStaleScratchDir(dir, cutoff, fs)) deleteScratchDir(dir, fs);
		}
	}
}

let sweepScheduled = false;

/**
 * The startup sweep, at most once per process and after startup has settled (a timer, not inline): a `/new` or
 * `/resume` does not walk the temp dirs again, and a first sweep that deletes large stale trees does not hold up
 * `session_start`. It runs after the restore that may just have touched the dir the session reuses.
 */
export function scheduleScratchSweep(): void {
	if (sweepScheduled) return;
	sweepScheduled = true;
	const timer = setTimeout(() => {
		try {
			sweepStaleScratchDirs();
		} catch {
			// best effort: a later process sweeps again
		}
	}, 0);
	timer.unref?.();
}

/** True for a dir createScratchDir could have made, as `lstat` shows it: a real dir of this user, mode 0700. */
function isOwnScratchShape(st: { uid: number; mode: number; isSymbolicLink(): boolean; isDirectory(): boolean }, uid: number): boolean {
	return !st.isSymbolicLink() && st.isDirectory() && st.uid === uid && (st.mode & 0o077) === 0;
}

/** True when the dir and nothing in it changed since `cutoff` (lstat only, links never followed, one device, walk capped). */
function isStaleScratchDir(dir: string, cutoff: number, fs: SweepFs): boolean {
	let top;
	try {
		top = fs.lstat(dir);
	} catch {
		return false; // gone already: nothing to delete
	}
	if (fs.uid === undefined || !isOwnScratchShape(top, fs.uid)) return false;
	let budget = SWEEP_WALK_CAP;
	const stack = [dir];
	while (stack.length > 0) {
		const path = stack.pop() as string;
		let st;
		try {
			st = fs.lstat(path);
		} catch {
			continue; // gone mid-walk: nothing it would have shown can be newer
		}
		if (--budget < 0) return false; // too many entries to judge: keep it
		if (st.mtimeMs > cutoff) return false;
		if (st.dev !== top.dev) return false; // a mount inside: rm would cross it, so keep the whole dir
		if (!st.isDirectory() || st.isSymbolicLink()) continue; // a link is never followed; a file has no children
		let children: readonly string[];
		try {
			children = fs.readdir(path);
		} catch {
			continue; // unreadable now: a later sweep judges it again
		}
		for (const child of children) stack.push(join(path, child));
	}
	return true;
}

/** Delete, but only what is still a scratch-shaped dir of this user (re-checked against a swap since the walk). */
function deleteScratchDir(dir: string, fs: SweepFs): void {
	let st;
	try {
		st = fs.lstat(dir);
	} catch {
		return;
	}
	if (fs.uid === undefined || !isOwnScratchShape(st, fs.uid)) return;
	try {
		fs.rm(dir, { recursive: true, force: true });
	} catch {
		// a dir that cannot be removed now goes to a later sweep
	}
}

/** True when `target` (relative to cwd, `~` expanded) is exactly `file`. */
export function isSamePath(target: string, file: string, cwd: string): boolean {
	if (target === "") return false;
	return resolvePath(target, cwd) === resolve(file);
}

/**
 * Where `resolved` really lands: its realpath, the target of a dangling link,
 * or the nearest real ancestor of a missing path. Undefined when that is
 * `resolved` itself, so there is nothing more to judge.
 */
function realTarget(resolved: string): string | undefined {
	let real: string;
	try {
		real = realpathSync(resolved);
	} catch {
		try {
			real = realpathLoose(resolve(dirname(resolved), readlinkSync(resolved)));
		} catch {
			real = realpathLoose(resolved);
		}
	}
	return real === resolved ? undefined : real;
}

/** Protected path (ask in auto): agent dir, .git/.pi/..., shell rc files, ... */
export function isProtectedPath(target: string, ctx: PathContext): boolean {
	if (target === "") return false;
	const resolved = resolvePath(target, ctx.cwd);
	if (ctx.planFile !== undefined && resolved === resolve(ctx.planFile)) return false;
	if (ctx.scratchDir !== undefined && isInsideScratch(resolved, ctx.scratchDir)) return false; // a cloned repo's .git is fair game there
	if (ctx.agentDir !== undefined && isInside(resolved, resolve(ctx.agentDir))) return true;
	if (isProtectedName(resolved)) return true;
	// a link is protected when where it points is
	const real = realTarget(resolved);
	if (real === undefined) return false;
	if (ctx.agentDir !== undefined && isInside(real, realpathLoose(resolve(ctx.agentDir)))) return true;
	// judged below the project's real location, so a project under a protected-looking directory is not flagged
	const realCwd = realpathLoose(resolve(ctx.cwd));
	return isProtectedName(isInside(real, realCwd) ? sep + relative(realCwd, real) : real);
}

function isProtectedName(path: string): boolean {
	if (path.split(sep).some((part) => PROTECTED_DIRS.has(part))) return true;
	if (path.includes(`${sep}.config${sep}git`)) return true;
	return PROTECTED_FILES.has(basename(path));
}

/** The project: the working directory, or the git repository it is in (never "/", home or its ancestors). */
export function isInProject(path: string, cwd: string): boolean {
	if (isInside(path, realpathLoose(resolve(cwd)))) return true;
	const repo = gitRepoRootOf(cwd);
	return repo !== undefined && isInside(path, repo);
}

/** Outside the project (ask in auto); the plan file is exempt. A link inside the project that points out of it is outside. */
export function isOutsideCwd(target: string, ctx: PathContext): boolean {
	if (target === "") return false;
	const resolved = resolvePath(target, ctx.cwd);
	if (ctx.planFile !== undefined && resolved === resolve(ctx.planFile)) return false;
	const scratch = scratchOf(ctx);
	if (scratch !== undefined && isInsideScratch(resolved, scratch)) return false;
	if (!isInside(resolved, resolve(ctx.cwd)) && !isInProject(resolved, ctx.cwd)) return true;
	const real = realTarget(resolved);
	return real !== undefined && !isInProject(real, ctx.cwd);
}

export interface SecretContext {
	/** Resolves relative paths for the home-directory checks. */
	cwd?: string;
	/** pi agent dir, when not the default ~/.pi/agent (its auth.json is a secret). */
	agentDir?: string;
}

/**
 * Secret file (asks in every mode): `.env` / `.env.*` (except
 * example/sample/template files), private keys (`id_rsa`, `*.pem`,
 * `*.key`), and credential stores under home (`~/.ssh`, `~/.aws`, pi's
 * `auth.json`, ...). Public keys (`*.pub`) are not secret.
 */
export function isSecretFile(path: string, ctx?: SecretContext): boolean {
	if (path === "") return false;
	if (isSecretPath(path, ctx)) return true;
	// a link is a secret when where it points is; a relative path only resolves with a cwd
	if (ctx?.cwd === undefined && !/^[/~]/.test(expandHome(path))) return false;
	const real = realTarget(resolvePath(path, ctx?.cwd ?? "/"));
	if (real === undefined) return false;
	const agentDir = ctx?.agentDir === undefined ? undefined : realpathLoose(resolve(ctx.agentDir));
	return isSecretPath(real, { cwd: ctx?.cwd, agentDir });
}

/** The name and location checks of isSecretFile, on the path as given. */
function isSecretPath(path: string, ctx?: SecretContext): boolean {
	// a process's environment (`/proc/self/environ`, `/proc/$$/environ`, `/proc/*/environ`) holds credentials
	if (/^\/proc\/[^/]+\/environ$/.test(path)) return true;
	// podman's login file lives in the runtime dir, outside home
	if (/^(\/run\/user\/\d+|\$\{?XDG_RUNTIME_DIR\}?)\/containers\/auth\.json$/.test(path)) return true;
	const name = basename(path);
	if (/^\.env(\..+)?$/.test(name)) return !/\.(example|sample|template|dist)$/.test(name);
	if (name.endsWith(".pub")) return false;
	if (SECRET_FILE_PATTERNS.some((pattern) => pattern.test(name))) return true;
	// relative paths only resolve with a cwd
	if (ctx?.cwd === undefined && !/^[/~]/.test(expandHome(path))) return false;
	const resolved = resolvePath(path, ctx?.cwd ?? "/");
	if (ctx?.agentDir !== undefined && resolved === join(resolve(ctx.agentDir), "auth.json")) return true;
	const home = homedir();
	return SECRET_HOME_PATHS.some((p) => isInside(resolved, join(home, p)));
}
