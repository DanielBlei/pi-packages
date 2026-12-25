/** Places auto writes without asking, run directories and destructive commands outside. */

import { gitGlobals } from "./git-globals.ts";
import { existsSync, lstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SAFETY_OFF_FLAGS } from "../modes/command-names.ts";
import { DANGEROUS_COMMANDS, DANGEROUS_ROOT_PREFIXES, LOCAL_MACHINE_ROOTS, containerCommand, pipModuleArgs } from "../modes/dangerous.ts";
import {
	gitRepoRootOf,
	isInside,
	isInsideScratch,
	isInsideSubagentArtifactDir,
	isSecretFile,
	realpathLoose,
	resolvePath,
	scratchOf,
} from "./paths.ts";
import { stripPrefixes } from "./prefix.ts";
import { EXEC_FLAGS, rtkInnerUnits, runnerInner, scanUnits, shellWord, type PathContext } from "./scan.ts";
import { findRoots, lexLine } from "./lexer.ts";
import { fileWriterTargets } from "./option-targets.ts";
import {
	DIR_CHANGERS,
	isDangerousFindDelete,
	wipesRepository,
	isDangerousRm,
	isDirectory,
	isInTempDir,
	startIn,
	stepDirs,
	unitsWithDirs,
	walkUnits,
	withoutRepoFlags,
	type DirState,
} from "./walk.ts";
import { segmentBlocker, targetProblem } from "./segment.ts";

/**
 * A root and arguments the catalogue asks about, as typed, as what a package launcher runs, or inside the container it
 * execs into. `depth` counts containers: inside one, what only changes that machine runs.
 */
function isCatalogued(root: string, args: string[], depth = 0): boolean {
	const inContainer = depth > 0;
	const unit = [root, ...args];
	const launched = pastPackageRunner(unit);
	if (launched !== unit) {
		const [name = "", ...rest] = launched;
		if (isCatalogued(basename(name), rest, depth)) return true;
	}
	if (DANGEROUS_ROOT_PREFIXES.some((p) => root.startsWith(p))) return true;
	if (!(inContainer && LOCAL_MACHINE_ROOTS.has(root))) {
		if (DANGEROUS_COMMANDS[root]?.(args, inContainer) === true) return true;
		const pip = pipModuleArgs(root, args);
		if (!inContainer && pip !== undefined && DANGEROUS_COMMANDS.pip?.(pip) === true) return true;
	}
	const inside = containerCommand(root, args);
	if (inside === undefined || depth >= 3) return false;
	// its own wrappers and `sh -c` scripts are read; rm and find paths are not host paths
	return scanUnits(inside.map(shellWord).join(" ")).some(([inner = "", ...rest]) => isCatalogued(basename(inner), rest, depth + 1));
}

/**
 * `cwd` is the directory the unit runs in: the session cwd, changed by an
 * earlier `cd`/`pushd` in the same command, or undefined when that `cd`
 * can't be resolved (`cd "$X"`, `cd -`).
 */
export function isDangerousUnit(unit: string[], ctx: PathContext, cwd: string | undefined, depth = 0): boolean {
	const [rootPath, ...args] = unit;
	if (rootPath === undefined) return false;
	const root = basename(rootPath);
	if (args.some((a) => SAFETY_OFF_FLAGS.has(a))) return true;
	// `$cmd …` or `eval "$x"` names no danger by itself (UNKNOWN-2); what a variable is known to hold is
	// judged on the expanded text, and privilege commands have their own check
	if (rootPath.startsWith("$")) return false;
	if (root === "rm" || root === "rmdir") {
		const targets = args.filter((a) => !a.startsWith("-"));
		if (targets.length > 0 && targets.every((target) => ownTempWord(target, ctx, cwd) || inRunDir(target, ctx, cwd ?? null))) return false;
		return isDangerousRm(args, ctx.cwd, cwd, ctx.scratchDir);
	}
	if (root === "find" && wipesRepository(args, ctx.cwd, cwd)) return true;
	if (root === "find" && args.includes("-delete")) return isDangerousFindDelete(args, ctx.cwd, cwd);
	if (isCatalogued(root, args)) return true;
	// rtk proxies the command after it (`rtk kubectl apply`, `rtk git push`)
	if (root === "rtk" && depth < 3) {
		const inner = rtkInnerUnits(args, depth).map(
			(u) =>
				stripPrefixes(
					u,
					u.map(() => false),
					false,
				)?.argv ?? u,
		);
		if (inner.some((u) => isDangerousUnit(u, ctx, cwd, depth + 1))) return true;
	}
	if (depth < 3) return runnerInner(unit).some((inner) => isDangerousUnit(inner, ctx, cwd, depth + 1));
	return false;
}

/**
 * Temp entries that are never "new": caches of code that gets loaded again (pi compiles its extensions into
 * `jiti`, so a write there can change pi-keeper itself) and other sessions' working dirs.
 */
const RESERVED_TEMP = /^(jiti|node-compile-cache|pi-.*|claude-.*)$/;

/** The top-level name under the OS temp dir that `path` is in or is; undefined outside it, or when temp holds the project. */
export function tempTop(path: string, ctx: PathContext): { dir: string; name: string } | undefined {
	const own = resolve(tmpdir());
	for (const temp of new Set([own, "/tmp"])) {
		const top = tempTopUnder(temp, path, ctx);
		// an entry of the other temp dir is remembered by its full path, so equal names don't collide
		if (top !== undefined) return temp === own ? top : { dir: top.dir, name: top.dir };
	}
	return undefined;
}

function tempTopUnder(temp: string, path: string, ctx: PathContext): { dir: string; name: string } | undefined {
	// a TMPDIR that is "/", home, or holds the project or pi's dir gives no allowance
	if (
		temp === dirname(temp) ||
		[homedir(), ctx.cwd, ctx.agentDir].some((held) => held !== undefined && isInside(realpathLoose(resolve(held)), realpathLoose(temp)))
	)
		return undefined;
	if (path === temp || !isInside(path, temp)) return undefined;
	const name = relative(temp, path).split(sep)[0] ?? "";
	return name === "" || name === ".." || RESERVED_TEMP.test(name) ? undefined : { dir: join(temp, name), name };
}

/** True for a temp entry that does not exist yet. */
export function isAbsent(path: string): boolean {
	try {
		lstatSync(path);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/**
 * Auto only: a write target that needs no ask although it is outside the project. A new temp entry, or one this
 * session created (still the user's own, not a link, and not leading elsewhere); the session plan file; a
 * subagent report.
 */
export function isAutoWritable(target: string, ctx: PathContext): boolean {
	if (ctx.tempEntries === undefined) return false;
	const resolved = resolvePath(target, ctx.cwd);
	if (ctx.planFile !== undefined && resolved === resolve(ctx.planFile)) return true;
	if (isInsideSubagentArtifactDir(target, ctx)) return !isSecretFile(resolved, ctx);
	const top = tempTop(resolved, ctx);
	if (top === undefined || isSecretFile(resolved, ctx)) return false;
	if (isAbsent(top.dir)) return true;
	return isOwnTemp(resolved, ctx);
}

/** An entry of temp this session created, or something inside it: still the user's own, not a link, not leading elsewhere. */
function isOwnTemp(resolved: string, ctx: PathContext): boolean {
	const top = tempTop(resolved, ctx);
	const entry = top === undefined ? undefined : ctx.tempEntries?.find((e) => e.split("\0")[0] === top.name);
	if (top === undefined || entry === undefined || isSecretFile(resolved, ctx)) return false;
	const created = entry.split("\0")[1];
	if (created !== undefined && created !== tempIdentity(top.name)) return false;
	try {
		const stat = lstatSync(top.dir);
		return !stat.isSymbolicLink() && stat.uid === process.getuid?.() && isInside(realpathLoose(resolved), realpathLoose(top.dir));
	} catch {
		return false;
	}
}

/** What identifies the file behind a recorded temp entry, or undefined when there is none. */
export function tempIdentity(name: string): string | undefined {
	try {
		const stat = lstatSync(isAbsolute(name) ? name : join(tmpdir(), name));
		return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
	} catch {
		return undefined;
	}
}

/** A removal word of a command run in `dir` that only names what this session created in temp (auto). */
function ownTempWord(word: string, ctx: PathContext, dir: string | null | undefined): boolean {
	if (ctx.tempEntries === undefined || dir === null || /[$`{]/.test(word)) return false;
	// a glob is judged by the directory in front of it
	const glob = word.search(/[*?[]/);
	const path = glob === -1 ? word : word.slice(0, Math.max(word.lastIndexOf("/", glob), 0));
	return path !== "" && isOwnTemp(resolvePath(path, dir ?? ctx.cwd), ctx);
}

/** A write target word of a command run in `dir`, judged by isAutoWritable when it can be resolved. */
export function autoWritableWord(word: string, ctx: PathContext, dir: string | null | undefined): boolean {
	if (ctx.tempEntries === undefined || dir === null || /[$`*?[{]/.test(word)) return false;
	return isAutoWritable(resolvePath(word, dir ?? ctx.cwd), ctx);
}

/** True when `path` is in the project (the cwd, or the git repository it is in), the scratch dir, the OS temp dir or a directory granted for running. */
function isRunnableDir(path: string, ctx: PathContext): boolean {
	const real = realpathLoose(path);
	if (isInside(real, realpathLoose(resolve(ctx.cwd))) || isInTempDir(real)) return true;
	// started in a subfolder: building from the repository root is still this project
	const repo = gitRepoRootOf(ctx.cwd);
	if (repo !== undefined && isInside(real, repo)) return true;
	const scratch = scratchOf(ctx);
	if (scratch !== undefined && isInsideScratch(path, scratch)) return true;
	return (ctx.outsideRunDirs ?? []).some((dir) => isInside(real, dir));
}

export const CLOSING_WORDS = new Set(["for", "select", "case", "esac", "done", "fi"]);

/**
 * Directories outside the project where a command that is not read-only runs
 * (`cd ../other && make`, `git -C ~/repo commit`). A read grant never covers
 * them: running is not reading.
 */
export function outsideRunTargets(command: string, ctx: PathContext): string[] {
	const found = new Set<string>();
	// `env -C dir cmd` loses its flag when the launcher is stripped, and a file flag names the project it works on
	const named = [
		...[...command.matchAll(/\benv\s+(?:-C\s*|--chdir[= ])([^\s;&|'"$]+)/g)].map((m) => m[1] ?? ""),
		...[...command.matchAll(/\b(?:cargo\b[^;&|]*--manifest-path|docker\s+compose\b[^;&|]*\s(?:-f|--file))[= ]\s*([^\s;&|'"$]+)/g)].map(
			(m) => dirname(m[1] ?? ""),
		),
	];
	for (const word of named) {
		const at = resolvePath(word, ctx.cwd);
		if (isDirectory(at) && !isRunnableDir(at, ctx)) found.add(realpathLoose(at));
	}
	for (const { unit, dirs, runs, repos } of walkUnits(command, ctx.cwd)) {
		if (DIR_CHANGERS.has(basename(unit[0] ?? ""))) continue;
		// a loop header, a closing word and `read` run nothing: the body, and a command in the header, are units of their own
		if (CLOSING_WORDS.has(unit[0] ?? "") || unit[0] === "read") continue;
		// `make -C "$X"` goes somewhere unknown from where it starts: starting outside still counts
		const worked = [...runs, ...repos];
		const places = new Set(worked.includes(undefined) ? [...worked, ...dirs] : worked);
		const argv = withoutRepoFlags(unit);
		for (const at of places) {
			if (at === undefined || isRunnableDir(at, ctx)) continue;
			// git is judged as if the repository were granted: a `log` or `status` there stays a read
			if (segmentBlocker({ argv, globs: argv.map(() => false) }, ctx.cwd, scratchOf(ctx), false, at, undefined, [at]) !== undefined)
				found.add(realpathLoose(at));
		}
	}
	return [...found];
}

/** The directories a "work in <dir>/" grant may name: existing ones, never "/", home or its ancestors. */
export function runGrantDirs(command: string, ctx: PathContext): string[] | undefined {
	const dirs = outsideRunTargets(command, ctx);
	const home = realpathLoose(homedir());
	const grantable = dirs.filter((dir) => isDirectory(dir) && !isInside(home, dir));
	return dirs.length > 0 && grantable.length === dirs.length ? grantable : undefined;
}

/** True when a file tool's path lands inside a directory granted for working in (auto only: the gate drops the grants elsewhere). */
export function isInWorkDir(target: string, ctx: PathContext): boolean {
	return inRunDir(target, ctx, undefined);
}

/**
 * The directories a "work in <dir>/" grant would need for these outside targets: each one's parent, or the target
 * itself when it is a repository. Undefined when one can't be named (relative, a variable, a glob), is missing (a
 * delete must name something that exists; a write, a parent that does), or is too broad to grant.
 */
export function workDirsOf(targets: readonly string[], ctx: PathContext, removing = false): string[] | undefined {
	const home = realpathLoose(homedir());
	const found = new Set<string>();
	for (const word of targets) {
		if (!/^(\/|~\/)/.test(word) || /[$`*?[{]/.test(word)) return undefined;
		const target = resolvePath(word, ctx.cwd);
		if (removing && !existsSync(target)) return undefined;
		const dir = existsSync(join(target, ".git")) ? target : dirname(target);
		if (!isDirectory(dir)) return undefined;
		const real = realpathLoose(dir);
		// "/", home, its ancestors and the temp root itself are too broad
		if (real === dirname(real) || isInside(home, real) || [tmpdir(), "/tmp"].some((temp) => realpathLoose(temp) === real)) return undefined;
		found.add(real);
	}
	return found.size > 0 ? [...found] : undefined;
}

/** True when the whole repository git would act on from `dir` is a granted directory or inside one. */
function inWorkGrantRepo(dir: string, ctx: PathContext): boolean {
	const real = realpathLoose(dir);
	let repo = real;
	// any enclosing repository counts, however high: git acts on all of it
	for (let at = real; at !== dirname(at); at = dirname(at)) {
		if (existsSync(join(at, ".git"))) {
			repo = at;
			break;
		}
	}
	return (ctx.outsideRunDirs ?? []).some((granted) => isInside(repo, granted));
}

/**
 * True when a write or removal target lands inside a directory granted for working in. `orSelf` also takes the
 * granted directory itself: writing into it is covered, removing it is not.
 */
export function inRunDir(word: string, ctx: PathContext, dir: string | null | undefined, orSelf = false): boolean {
	const dirs = ctx.outsideRunDirs ?? [];
	if (dirs.length === 0 || dir === null || /[$`*?[{]/.test(word)) return false;
	const real = realpathLoose(resolvePath(word, dir ?? ctx.cwd));
	return dirs.some((granted) => (orSelf || real !== granted) && isInside(real, granted));
}

/** Commands that delete what their operands name. */
export const REMOVERS = new Set(["rm", "rmdir", "unlink", "shred", "rimraf", "del", "del-cli"]);

/** The words after which a package manager runs a package's command. */
const LAUNCH_WORDS: Record<string, readonly string[]> = { npm: ["exec", "x"], pnpm: ["dlx", "exec"], yarn: ["dlx", "exec"] };

/** Launcher options that take a separate value. */
const LAUNCHER_VALUE_FLAGS = new Set(["-p", "--package", "-w", "--workspace", "--filter", "-F", "-C", "--dir", "--prefix", "--registry"]);

/** Packages whose command has another name. */
const PACKAGE_COMMANDS: Record<string, string> = { "firebase-tools": "firebase", "netlify-cli": "netlify", "aws-cdk": "cdk" };

/**
 * `npx rimraf d`, `pnpm exec wrangler@latest deploy`: the command the launcher runs, from its name on. The same array
 * when the unit launches nothing.
 */
function pastPackageRunner(unit: readonly string[]): readonly string[] {
	const head = basename(unit[0] ?? "");
	let k = 1;
	const skipOptions = (): void => {
		while ((unit[k] ?? "").startsWith("-")) k += LAUNCHER_VALUE_FLAGS.has(unit[k] as string) ? 2 : 1;
	};
	if (head !== "npx" && head !== "bunx") {
		skipOptions();
		if (head === "yarn" && unit[k] === "workspace") k += 2;
		if (!LAUNCH_WORDS[head]?.includes(unit[k] ?? "")) return unit;
		k++;
	}
	skipOptions();
	const [spelled, ...rest] = unit.slice(k);
	if (spelled === undefined) return unit;
	const name = spelled.replace(/(?<=.)@[^/]*$/, "");
	return [PACKAGE_COMMANDS[name] ?? name, ...rest];
}

/** The operands of a command line: words that aren't flags, and everything after `--`. */
function operandsOf(args: readonly string[]): string[] {
	const out: string[] = [];
	let end = false;
	for (const a of args) {
		if (!end && a === "--") end = true;
		else if (end || a === "-" || !a.startsWith("-")) out.push(a);
	}
	return out;
}

/**
 * Whether a destructive command's target word is outside the project: a
 * literal path outside the cwd and the scratch dir, a protected path, or a
 * word that can't be resolved (`$X`, a relative path after an unresolvable
 * `cd`). A glob is judged by the directory in front of it (`/tmp/x/*` is
 * `/tmp/x`, `*.o` is the cwd). Unlike the write rule, unresolvable counts:
 * deleting the wrong thing can't be undone.
 */
function destructiveOutside(word: string, ctx: PathContext, dir: string | undefined): boolean {
	if (/[$`]/.test(word)) return true;
	let path = word;
	const glob = path.search(/[*?[{]/);
	if (glob !== -1) {
		const slash = path.lastIndexOf("/", glob);
		path = slash === -1 ? "." : slash === 0 ? "/" : path.slice(0, slash);
	}
	const problem = targetProblem({ word: path, glob: false }, ctx.cwd, dir === undefined ? null : dir, ctx.scratchDir);
	return problem === "unchecked" || problem === "outside" || problem === "protected";
}

/** Git subcommands that overwrite or discard work (`reset` only with --hard, `stash` only drop/clear). */
function isDestructiveGit(sub: string | undefined, rest: readonly string[]): boolean {
	if (sub === "checkout" || sub === "restore" || sub === "clean") return true;
	if (sub === "reset") return rest.includes("--hard");
	return sub === "stash" && (rest[0] === "drop" || rest[0] === "clear");
}

/**
 * The directories a destructive git command acts on: where it runs, moved by
 * `-C <dir>` (repeatable), plus `--git-dir` / `--work-tree`. undefined entries
 * can't be resolved. Empty when the command isn't destructive.
 */
function gitDestructiveDirs(args: readonly string[], dir: string | undefined): Array<string | undefined> {
	const dirs: Array<string | undefined> = [];
	let where = dir;
	const resolveIn = (value: string, base: string | undefined): string | undefined =>
		/[$*?[{`]/.test(value) || (base === undefined && !/^[/~]/.test(value)) ? undefined : resolvePath(value, base ?? "/");
	const { at, options } = gitGlobals(args);
	for (const { flag, value } of options) {
		if (flag === "-C") where = value === undefined ? undefined : resolveIn(value, where);
		else if (flag === "--git-dir" || flag === "--work-tree") dirs.push(value === undefined ? undefined : resolveIn(value, where));
	}
	if (!isDestructiveGit(args[at], args.slice(at + 1))) return [];
	return [where, ...dirs];
}

/** Pipeline stages that only pass on lines of their input: the file list comes from further back. */
const LINE_FILTERS = new Set(["grep", "head", "tail", "sort", "uniq", "tac"]);

/** The paths a producer stage lists, as words to judge; undefined when they can't be known. */
function producedPaths(argv: readonly string[]): string[] | undefined {
	const unit = argv[0] === "rtk" ? argv.slice(1) : argv;
	const name = basename(unit[0] ?? "");
	const args = unit.slice(1);
	const operands = args.filter((a) => !a.startsWith("-"));
	if (name === "find") {
		// following links can list files anywhere
		if (args.includes("-L") || args.includes("-follow")) return undefined;
		return findRoots(args);
	}
	if (name === "git") return args[0] === "ls-files" || (args[0] === "diff" && args.includes("--name-only")) ? ["."] : undefined;
	if (name === "ls") return operands.length > 0 ? operands : ["."];
	// `rg -l pat dir`, `grep -rl pat dir`: the pattern is first, the rest are where the names come from
	if ((name === "rg" || name === "grep") && args.some((a) => /^(-[a-zA-Z]*l[a-zA-Z]*|--files-with-matches|--files)$/.test(a))) {
		const roots = args.includes("--files") ? operands : operands.slice(1);
		return roots.length > 0 ? roots : ["."];
	}
	// xargs splits what it reads on blanks and takes quotes and backslashes: only a plain word is one path
	if (name === "echo" || (name === "printf" && operands.every((a) => !a.includes("%"))))
		return operands.every((a) => !/[\s'"\\]/.test(a)) ? operands : undefined;
	return undefined;
}

/**
 * Commands that get their operands from stdin through `xargs`, with the paths
 * the pipeline feeds them (undefined when those can't be known).
 */
export function xargsFed(
	command: string,
	ctx: PathContext,
	wanted: (name: string) => boolean,
): Array<{ name: string; words: string[] | undefined; dir: string | undefined }> {
	const out: Array<{ name: string; words: string[] | undefined; dir: string | undefined }> = [];
	const tokens = command.includes("xargs") ? lexLine(command) : null;
	if (tokens === null) return out;
	let state = startIn(ctx.cwd);
	let before = ";";
	const subshells: DirState[] = [];
	let stages: string[][] = [[]];
	const flush = (): void => {
		for (const [k, stage] of stages.entries()) {
			const x = stage.findIndex((w) => basename(w) === "xargs");
			if (x === -1) continue;
			const inner =
				stripPrefixes(
					stage.slice(x),
					stage.slice(x).map(() => false),
					false,
				)?.argv ?? [];
			const name = basename(inner[0] === "rtk" ? (inner[1] ?? "") : (inner[0] ?? ""));
			if (!wanted(name)) continue;
			let words: string[] | undefined;
			for (let back = k - 1; back >= 0; back--) {
				const producer = stages[back] ?? [];
				const head = basename(producer[0] ?? "");
				// a filter reading only stdin: no file operand beyond grep's pattern
				if (back > 0 && LINE_FILTERS.has(head) && producer.slice(1).filter((a) => !a.startsWith("-")).length <= (head === "grep" ? 1 : 0))
					continue;
				words = producedPaths(producer);
				break;
			}
			for (const dir of state.dirs) out.push({ name, words, dir });
		}
		if (stages.length === 1)
			stepDirs(stripPrefixes(stages[0] ?? [], [], false)?.argv ?? [], state, true, before === ";" || before === "\n");
		stages = [[]];
	};
	for (const token of tokens) {
		if ("word" in token) stages[stages.length - 1]?.push(token.word);
		else if ("op" in token) {
			if (token.op === "|" || token.op === "|&") stages.push([]);
			else {
				flush();
				before = token.op;
			}
			if (token.op === "(") subshells.push({ ...state });
			else if (token.op === ")") state = subshells.pop() ?? state;
		}
	}
	flush();
	return out;
}

/**
 * Targets of deleting or overwriting commands that are outside the project
 * (see destructiveOutside), for auto mode's "asks every time" rule:
 * `rm`/`rmdir`/`unlink`/`shred` operands, `find … -delete` and `-exec rm`
 * start paths, `truncate` operands, the sources of `mv`, and git
 * `checkout`/`restore`/`clean`/`reset --hard`/`stash drop|clear` aimed at
 * another directory (`-C`, or after a `cd`). Unknown targets (an unlisted
 * flag of `mv`/`truncate`) are listed as "(targets unknown)". Inside the
 * project nothing matches: auto stays permissive there. `dd of=` and the
 * critical-path cases are already dangerous commands.
 */
export function outsideDestructiveTargets(command: string, ctx: PathContext): string[] {
	const found: string[] = [];
	const check = (word: string, dir: string | undefined): void => {
		if (destructiveOutside(word, ctx, dir) && !inRunDir(word, ctx, dir) && !ownTempWord(word, ctx, dir)) found.push(word);
	};
	for (const { words, dir } of xargsFed(command, ctx, (name) => REMOVERS.has(name) || name === "truncate" || name === "mv")) {
		if (words === undefined) found.push("(targets unknown)");
		else for (const word of words) check(word, dir);
	}
	for (const { unit: typed, dir } of unitsWithDirs(command, ctx)) {
		const unit = pastPackageRunner(typed);
		const name = basename(unit[0] ?? "");
		const args = unit.slice(1);
		if (REMOVERS.has(name)) {
			for (const word of operandsOf(args)) check(word, dir);
		} else if (name === "find") {
			const execs = args.flatMap((a, j) => (EXEC_FLAGS.has(a) ? [basename(args[j + 1] ?? "")] : []));
			if (!args.includes("-delete") && !execs.some((c) => REMOVERS.has(c) || c === "truncate" || c === "mv")) continue;
			for (const word of findRoots(args)) check(word, dir);
		} else if (name === "truncate" || name === "mv") {
			const targets = fileWriterTargets(
				name,
				args,
				args.map(() => false),
			);
			if (targets === null) {
				found.push("(targets unknown)");
				continue;
			}
			// mv removes its sources; its destination is a write, which auto leaves to the write rule
			const sources =
				name === "truncate" ? targets : targets.some((t) => t.dir === true) ? targets.filter((t) => t.dir !== true) : targets.slice(0, -1);
			for (const t of sources) check(t.word, dir);
		} else if (name === "git") {
			for (const gitDir of gitDestructiveDirs(args, dir)) {
				if (gitDir === undefined) found.push("(git directory unknown)");
				else if (destructiveOutside(gitDir, ctx, ctx.cwd) && !inWorkGrantRepo(resolvePath(gitDir, ctx.cwd), ctx)) found.push(gitDir);
			}
		}
	}
	return found;
}
