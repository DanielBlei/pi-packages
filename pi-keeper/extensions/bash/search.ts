import { gitGlobals } from "./git-globals.ts";
import { spawnSync } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { RTK_DISPLAY_FLAGS } from "../modes/command-names.ts";
import { isInside, isSecretFile, isSubagentArtifactPath, realpathLoose, resolvePath, scratchOf } from "./paths.ts";
import { globMatches, globToRegExp, surelyMatches } from "./glob.ts";
import type { PathContext } from "./scan.ts";
import {
	FIND_EXEC,
	PASS_THROUGH,
	findRoots,
	findScan,
	gitUntracked,
	isReadingCommand,
	lexLine,
	lineCommands,
	lsOperands,
	stripPipeWrappers,
	treeScan,
	xargsCommand,
} from "./lexer.ts";
import { DIR_CHANGERS, redirectPlaces, unitsWithDirs, walkUnits, type Dir } from "./walk.ts";
import { targetProblem } from "./segment.ts";
import { autoWritableWord, inRunDir } from "./places.ts";
import { isOutsideCwdRead } from "./outside-reads.ts";

/**
 * How deep and how wide a recursive search is scanned for secret files; hitting
 * either asks. Generous enough for a real project tree (a benchmark suite with
 * demo apps is tens of thousands of files), bounded so a search over `/` or the
 * home directory still gives up quickly instead of walking the disk.
 */
const SEARCH_SCAN_DEPTH = 16;

const SEARCH_SCAN_ENTRIES = 200_000;

/** Directories the scan skips: huge, and not where secrets live. Dependencies, virtualenvs and build output; a project's own source stays scanned. */
const SEARCH_SKIP_DIRS = new Set([
	".git",
	"node_modules",
	".venv",
	"venv",
	".tox",
	".nox",
	".mypy_cache",
	".pytest_cache",
	".ruff_cache",
	"__pycache__",
	"site-packages",
	"dist",
	"build",
	"target",
	".gradle",
	".next",
	".cache",
]);

type SearchKind = "grep" | "rg" | "fd" | "rtkgrep";

/** Options of search tools that take a value (short letters; long names), so their value isn't taken for a path or the pattern. */
const SEARCH_VALUES: Record<SearchKind, { short: string; longs: string[] }> = {
	grep: {
		short: "efmABCdD",
		longs: [
			"regexp",
			"file",
			"max-count",
			"after-context",
			"before-context",
			"context",
			"directories",
			"devices",
			"include",
			"exclude",
			"exclude-from",
			"exclude-dir",
			"label",
			"binary-files",
		],
	},
	rg: {
		short: "efgtTmABCjMEdr",
		longs: [
			"regexp",
			"file",
			"glob",
			"iglob",
			"type",
			"type-not",
			"type-add",
			"type-clear",
			"max-count",
			"after-context",
			"before-context",
			"context",
			"threads",
			"max-columns",
			"encoding",
			"max-depth",
			"replace",
			"sort",
			"sortr",
			"colors",
			"engine",
			"pre",
			"pre-glob",
			"path-separator",
			"ignore-file",
			"max-filesize",
			"hostname-bin",
		],
	},
	// rtk grep: its own -l/-m/-t, then ripgrep's extra args; -r and -R are not rg's --replace here but a grep habit
	rtkgrep: {
		short: "lmtefgABCjMEd",
		longs: [
			"max-len",
			"max",
			"file-type",
			"regexp",
			"file",
			"glob",
			"iglob",
			"type",
			"type-not",
			"max-count",
			"after-context",
			"before-context",
			"context",
			"threads",
			"max-depth",
			"sort",
			"sortr",
			"engine",
			"pre",
			"ignore-file",
			"max-filesize",
		],
	},
	fd: {
		short: "dtecEjSox",
		longs: [
			"max-depth",
			"type",
			"extension",
			"exclude",
			"threads",
			"size",
			"owner",
			"color",
			"changed-within",
			"changed-before",
			"search-path",
		],
	},
};

export interface SearchScan {
	/** Searches directories recursively (`grep -r`, `rtk grep -r`). */
	recursive: boolean;
	/** Looks at hidden or git-ignored files (`--hidden`, `-u`, `--no-ignore`). */
	unrestricted: boolean;
	/** Paths searched; "." when none were given. */
	roots: string[];
	includes: string[];
	excludes: string[];
	excludeDirs: string[];
}

/** Flags, pattern and paths of one grep / rg / fd / rtk grep command line. */
export function scanSearch(kind: SearchKind, args: readonly string[]): SearchScan {
	const values = SEARCH_VALUES[kind];
	const scan: SearchScan = { recursive: false, unrestricted: false, roots: [], includes: [], excludes: [], excludeDirs: [] };
	const operands: string[] = [];
	let patternFlag = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (a === "--") {
			operands.push(...args.slice(k + 1));
			break;
		}
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const name = (eq === -1 ? a : a.slice(0, eq)).slice(2);
			const takesValue = values.longs.includes(name);
			const value = eq !== -1 ? a.slice(eq + 1) : takesValue ? args[k + 1] : undefined;
			if (takesValue && eq === -1) k++;
			if (name === "recursive" || (name === "directories" && value === "recurse")) scan.recursive = true;
			if (name === "hidden" || name === "unrestricted" || name.startsWith("no-ignore")) scan.unrestricted = true;
			if (name === "regexp" || name === "file" || name === "files") patternFlag = true;
			if (value !== undefined && kind === "grep") {
				if (name === "include") scan.includes.push(value);
				else if (name === "exclude") scan.excludes.push(value);
				else if (name === "exclude-dir") scan.excludeDirs.push(value);
			}
		} else if (a.startsWith("-") && a !== "-") {
			for (let c = 1; c < a.length; c++) {
				const ch = a[c];
				if ((kind === "grep" || kind === "rtkgrep") && (ch === "r" || ch === "R")) scan.recursive = true;
				if (kind === "grep" && ch === "d" && (a.slice(c + 1) || args[k + 1]) === "recurse") scan.recursive = true;
				if (ch === "u" || (ch === "." && kind !== "grep") || (kind === "fd" && (ch === "H" || ch === "I"))) scan.unrestricted = true;
				if ((ch === "e" || ch === "f") && kind !== "fd") patternFlag = true;
				if (values.short.includes(ch)) {
					if (c === a.length - 1) k++;
					break;
				}
			}
		} else operands.push(a);
	}
	// the first operand is the pattern, unless -e/-f/--files gave it
	if (!patternFlag) operands.shift();
	scan.roots = operands.length > 0 ? operands : ["."];
	return scan;
}

/** What makes a recursive search ask: a secret file it can reach, or something that can't be checked. */
export interface SearchHit {
	path: string;
	why: "secret" | "unchecked" | "limit";
}

/** How many "tracked by git" answers are cached (the check is one git process per file). */
const TRACKED_CACHE_LIMIT = 200;

/** A cached answer is trusted for this long: a file untracked later (git rm --cached) is checked again. */
const TRACKED_CACHE_TTL_MS = 30_000;

const trackedFiles = new Map<string, { tracked: boolean; at: number }>();

/**
 * True when git tracks `file` in the repository that holds it. That is how a
 * committed fixture (a demo certificate, a template `.env`) is told from a
 * credential the user keeps next to it: `git -C <its dir> ls-files
 * --error-unmatch -- <name>` resolves the enclosing repository, so a file in
 * a submodule is judged by the submodule. No git, no repository, an error or
 * a timeout all answer false, so the search still asks.
 */
export function isTrackedFile(file: string): boolean {
	const now = Date.now();
	const cached = trackedFiles.get(file);
	if (cached !== undefined && now - cached.at < TRACKED_CACHE_TTL_MS) return cached.tracked;
	let tracked = false;
	try {
		// the file's own name, from its own directory: no pattern a shell could expand
		const result = spawnSync("git", ["-C", dirname(file), "ls-files", "--error-unmatch", "--", basename(file)], {
			stdio: "ignore",
			timeout: 5_000,
			windowsHide: true,
		});
		tracked = result.status === 0;
	} catch {
		tracked = false;
	}
	if (trackedFiles.size >= TRACKED_CACHE_LIMIT) trackedFiles.clear();
	trackedFiles.set(file, { tracked, at: now });
	return tracked;
}

/** True when git ignores `file`. No git, no repository or an error answers false, so the search still asks. */
function isIgnoredFile(file: string): boolean {
	const options = { stdio: "ignore", timeout: 5_000, windowsHide: true } as const;
	return spawnSync("git", ["-C", dirname(file), "check-ignore", "-q", "--", basename(file)], options).status === 0;
}

/**
 * A `git grep` that also reads files git does not track (git accepts shortened long options); undefined for any other
 * git command. `keepsIgnored`: it leaves out what `.gitignore` names, as `--untracked` does by default.
 */
function untrackedGitGrep(
	args: readonly string[],
	dir: string | undefined,
): { roots: Array<string | undefined>; scan: SearchScan; keepsIgnored: boolean } | undefined {
	const { at, options } = gitGlobals(args);
	if (args[at] !== "grep") return undefined;
	const rest = args.slice(at + 1);
	const end = rest.indexOf("--");
	const flags = end === -1 ? rest : rest.slice(0, end);
	const noIndex = flags.some((a) => /^--no-in/.test(a));
	if (!noIndex && !flags.some((a) => /^--unt/.test(a))) return undefined;
	let from = dir;
	for (const { flag, value: target = "" } of options) {
		if (flag === "-C")
			from = /[$`]/.test(target) || (from === undefined && !/^[/~]/.test(target)) ? undefined : resolvePath(target, from ?? "/");
		else if (flag === "--git-dir" || flag === "--work-tree") from = undefined;
	}
	const scan = scanSearch("grep", rest);
	// `:(exclude)x` and other pathspec magic: the whole directory
	const words = scan.roots.map((word) => (word.startsWith(":") ? "." : word));
	const roots = words.flatMap((word) =>
		/[$`]/.test(word) || (from === undefined && !/^[/~]/.test(word)) ? [undefined] : expandSearchRoot(word, from ?? "/"),
	);
	const keepsIgnored = noIndex ? flags.some((a) => /^--exc/.test(a)) : !flags.some((a) => /^--no-exc/.test(a));
	return { roots, scan: { ...scan, includes: [], excludes: [], excludeDirs: [] }, keepsIgnored };
}

/**
 * Secret files a search would read that the user did not commit: a file git
 * tracks in the searched project is repository content (a fixture, a template),
 * and searching it is what working in that project means. A file git does not
 * track stays a reason to ask, and so does every secret in a tree the user may
 * not read: outside the cwd and outside the granted read directories.
 */
function uncommittedSecrets(secrets: readonly string[], readable: boolean): string[] {
	return readable ? secrets.filter((file) => !isTrackedFile(file)) : [...secrets];
}

/**
 * Secret files under `root` (see isSecretFile), a bounded walk that stops once it has a few. A search skips
 * SEARCH_SKIP_DIRS and symlinks; an `upload` skips neither, since `scp -r` sends both. `limit` is set when a bound
 * was hit (or an upload's directory can't be listed): the tree can't be ruled out.
 */
export function secretFilesUnder(root: string, ctx: PathContext, scan: SearchScan, upload = false): { secrets: string[]; limit: boolean } {
	const walked = new Set<string>();
	const secrets: string[] = [];
	const sctx = { cwd: ctx.cwd, agentDir: ctx.agentDir };
	const fileOk = (name: string): boolean =>
		(scan.includes.length === 0 || scan.includes.some((g) => globMatches(g, name))) && !scan.excludes.some((g) => surelyMatches(g, name));
	let entries = 0;
	let limit = false;
	const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
	while (stack.length > 0 && secrets.length < 3) {
		const { dir, depth } = stack.pop() as { dir: string; depth: number };
		let listing;
		try {
			listing = readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			// a directory an upload would send but the check can't list
			const code = (error as NodeJS.ErrnoException).code;
			if (upload && code !== "ENOENT" && code !== "ENOTDIR") limit = true;
			continue;
		}
		for (const entry of listing) {
			if (++entries > SEARCH_SCAN_ENTRIES) return { secrets, limit: true };
			const full = join(dir, entry.name);
			let isDir = entry.isDirectory();
			let isFile = entry.isFile();
			// `scp -r` follows links, so an upload is checked through them
			if (upload && entry.isSymbolicLink()) {
				try {
					const stat = statSync(full);
					isDir = stat.isDirectory();
					isFile = stat.isFile();
					if (isDir) {
						const real = realpathSync(full);
						if (walked.has(real)) continue;
						walked.add(real);
					}
				} catch {
					continue;
				}
			}
			if (isDir) {
				if ((!upload && SEARCH_SKIP_DIRS.has(entry.name)) || scan.excludeDirs.some((g) => surelyMatches(g, entry.name))) continue;
				if (depth + 1 > SEARCH_SCAN_DEPTH) limit = true;
				else stack.push({ dir: full, depth: depth + 1 });
			} else if (isFile && fileOk(entry.name) && isSecretFile(full, sctx)) secrets.push(full);
		}
	}
	return { secrets, limit };
}

/** The paths a root word stands for: itself, or for a glob its directory-level matches (what the shell would pass). */
function expandSearchRoot(word: string, dir: string): string[] {
	const glob = word.search(/[*?[{]/);
	if (glob === -1) return [resolvePath(word, dir)];
	const slash = word.lastIndexOf("/", glob);
	const prefix = resolvePath(slash === -1 ? "." : slash === 0 ? "/" : word.slice(0, slash), dir);
	const last = word.slice(slash + 1);
	const pattern = /[/{]/.test(last) ? null : globToRegExp(last);
	if (pattern === null) return [prefix]; // glob in a directory name, or a brace: search the whole prefix
	try {
		return readdirSync(prefix)
			.filter((name) => pattern.test(name) && (!name.startsWith(".") || last.startsWith(".")))
			.map((name) => join(prefix, name));
	} catch {
		return [prefix];
	}
}

/**
 * Secret files a recursive search in `command` can reach, for the
 * `secretSearch` ask (every mode, beating any allow). Searches that count:
 * - `grep -r`/`-R`/`--recursive` (and egrep/fgrep): hidden files included;
 * - `rg`, `rtk rg` and `fd` with `--hidden`, `-u`/`-uu`/`-uuu`, `--no-ignore`:
 *   plain `rg` skips dotfiles and git-ignored files by default (ripgrep's
 *   `--hidden` docs: "hidden files and directories are skipped"), so a `.env`
 *   stays unread and a plain `rg KEY` is silent;
 * - `rtk grep` with `-r`/`-R`/`--recursive` or those rg flags. A plain
 *   `rtk grep KEY .` runs ripgrep, which skips dotfiles like plain `rg`
 *   (checked with rtk 0.42: `.env` is not read), so it is silent; with `-r`
 *   rtk does read `.env`.
 * - `git grep --untracked` / `--no-index`; a plain `git grep` reads only what git tracks.
 * The walk is bounded (see secretFilesUnder); a bound hit, or a search path
 * that can't be resolved (`$DIR`, a relative path after an unresolvable
 * `cd`), fails closed. A named file (`grep -r x .env`) is secretBash's job.
 */
export function secretSearchHits(command: string, ctx: PathContext & { outsideReadsAllowed?: boolean }): SearchHit[] {
	const hits: SearchHit[] = [];
	const shown = (path: string): string => {
		const rel = relative(ctx.cwd, path);
		return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) ? rel : path;
	};
	const searches: Array<{ roots: Array<string | undefined>; scan: SearchScan; pipe?: boolean; keepsIgnored?: boolean }> = [];
	for (const { unit, dir } of unitsWithDirs(command, ctx)) {
		const viaRtk = basename(unit[0] ?? "") === "rtk";
		let name = basename(unit[0] ?? "");
		let args = unit.slice(1);
		if (viaRtk) {
			const at = args.findIndex((a) => !RTK_DISPLAY_FLAGS.test(a));
			name = args[at] ?? "";
			args = at === -1 ? [] : args.slice(at + 1);
		}
		if (name === "git") {
			const search = untrackedGitGrep(args, dir);
			if (search !== undefined) searches.push(search);
			continue;
		}
		let kind: SearchKind | undefined;
		if (name === "grep") kind = viaRtk ? "rtkgrep" : "grep";
		else if (name === "egrep" || name === "fgrep") kind = viaRtk ? undefined : "grep";
		else if (name === "rg") kind = "rg";
		else if (name === "fd" || name === "fdfind") kind = viaRtk ? undefined : "fd";
		if (kind === undefined) continue;
		const scan = scanSearch(kind, args);
		const roots = scan.roots.flatMap((word): Array<string | undefined> => {
			if (/[$`]/.test(word) || (dir === undefined && !/^[/~]/.test(word))) return [undefined];
			return expandSearchRoot(word, dir ?? "/");
		});
		const triggers = kind === "grep" ? scan.recursive : kind === "rtkgrep" ? scan.recursive || scan.unrestricted : scan.unrestricted;
		if (triggers) searches.push({ roots, scan });
	}
	searches.push(...pipedListSearches(command, ctx));
	for (const { roots, scan, pipe, keepsIgnored } of searches) {
		for (const root of roots) {
			if (root === undefined) {
				hits.push({ path: "(search path)", why: "unchecked" });
				continue;
			}
			// a committed fixture under a directory this session may read is repository content, not the user's credential
			const real = realpathLoose(resolve(root));
			const readable = isInside(real, resolve(ctx.cwd)) || (ctx.outsideReadDirs ?? []).some((dir) => isInside(real, dir));
			// a file list of a directory outside the project is not walked while reading there is still to be asked
			const listed = pipe === true && !readable;
			if (listed && ctx.outsideReadsAllowed !== true && isOutsideCwdRead(root, ctx)) {
				hits.push({ path: shown(root), why: "unchecked" });
				continue;
			}
			// the listed files are read whatever folder or link they come from, so the walk goes there too
			const { secrets, limit } = secretFilesUnder(root, ctx, scan, listed);
			const read = uncommittedSecrets(secrets, readable);
			// the walk stops at three, so with three found another one may not be ignored
			if (keepsIgnored === true && secrets.length < 3 && !limit && read.every(isIgnoredFile)) continue;
			for (const secret of read) hits.push({ path: shown(secret), why: "secret" });
			if (limit && secrets.length === 0) hits.push({ path: shown(root), why: "limit" });
		}
	}
	return hits;
}

/** A search over `roots` from a file list: `pipe` is set, so a root outside the project is walked only if it may be read. */
interface ListSearch {
	roots: Array<string | undefined>;
	scan: SearchScan;
	pipe: boolean;
}

/**
 * The searches a file list makes, when a reader gets the names: `ls`, `find` or `git ls-files` (untracked)
 * whose output reaches `xargs <reader>` through pass-through filters, groups and wrappers; and a `find` whose
 * `-exec` / `-ok` runs a reader. Every reader but the NON_READING ones counts. The tree a list walks is
 * searched the way a recursive search is. A `cd` in the command, or a path that can't be resolved, is
 * unchecked. Tracked files (`git ls-files`) are content, and a list the lexer can't read is unchecked.
 */
function pipedListSearches(command: string, ctx: PathContext): ListSearch[] {
	const tokens = lexLine(command);
	if (tokens === null) {
		const mayList = /\b(xargs|find|ls|git)\b/.test(command) && /\b(xargs|-exec|-execdir|-ok|-okdir)\b/.test(command);
		return mayList ? [{ roots: [undefined], scan: treeScan(), pipe: true }] : [];
	}
	const cmds = lineCommands(tokens);
	const changesDir = walkUnits(command, ctx.cwd).some(
		({ unit, dirs }) => DIR_CHANGERS.has(basename(unit[0] ?? "")) || dirs.some((dir) => dir !== ctx.cwd),
	);
	const rootsOf = (words: string[]): Array<string | undefined> =>
		words.flatMap((word) => (changesDir || /[$`]/.test(word) ? [undefined] : expandSearchRoot(word, ctx.cwd)));
	// the search a list-making command is, or undefined for any other command
	const listOf = (argv: string[]): ListSearch | undefined => {
		const [name = "", ...args] = argv;
		const base = basename(name);
		if (base === "ls") return { roots: rootsOf(lsOperands(args)), scan: treeScan(), pipe: true };
		if (base === "find") return { roots: rootsOf(findRoots(args)), scan: findScan(args), pipe: true };
		if (base === "git") {
			const at = args.indexOf("ls-files");
			if (at === -1 || !gitUntracked(args.slice(at + 1))) return undefined;
			// `git -C <dir> ls-files` names another repository than the cwd's: not judged
			return { roots: at === 0 ? rootsOf(["."]) : [undefined], scan: treeScan(), pipe: true };
		}
		return undefined;
	};
	// the lists that reach a command through its pipe, walking back through pass-through filters
	const feeding = (indexes: number[], depth: number): ListSearch[] =>
		indexes.flatMap((idx) => {
			const cmd = cmds[idx];
			if (cmd === undefined) return [];
			const argv = stripPipeWrappers(cmd.argv);
			const found = listOf(argv);
			if (found !== undefined) return [found];
			if (!PASS_THROUGH.has(basename(argv[0] ?? ""))) return [];
			// a chain this deep is not followed: its list is unchecked
			return depth < 16 ? feeding(cmd.feeders, depth + 1) : [{ roots: [undefined], scan: treeScan(), pipe: true }];
		});
	const out: ListSearch[] = [];
	for (const cmd of cmds) {
		const argv = stripPipeWrappers(cmd.argv);
		const root = basename(argv[0] ?? "");
		if (root === "find" && argv.slice(1).some((a, k, all) => FIND_EXEC.has(a) && isReadingCommand(all[k + 1]))) {
			const found = listOf(argv);
			if (found !== undefined) out.push(found);
		}
		if ((root === "xargs" || root === "parallel") && isReadingCommand(stripPipeWrappers(xargsCommand(argv.slice(1)))[0]))
			out.push(...feeding(cmd.feeders, 0));
	}
	return out;
}

/**
 * Literal redirection targets that are outside the project or protected (`> f`, `>> f`, `&> f`, `>| f`, `2> f`).
 * With `pair`, each is judged where the shell opens it (redirectPlaces); otherwise, or when that can't be told,
 * from the cwd and every directory a unit runs in (a `cd` moves them). /dev/null, fd duplications and
 * unresolvable targets are neither.
 */
export function redirectTargets(command: string, ctx: PathContext, want: "outside" | "protected", pair = false): string[] {
	const tokens = lexLine(command);
	const targets = tokens === null ? redirectTextTargets(command) : tokens.flatMap((token) => ("redirect" in token ? [token.redirect] : []));
	if (targets.length === 0) return [];
	const places = pair ? redirectPlaces(command, ctx.cwd) : undefined;
	const line = places === undefined ? [...new Set<Dir>([ctx.cwd, ...unitsWithDirs(command, ctx).map((unit) => unit.dir)])] : [];
	const judged = new Map<string, boolean>();
	const outside = (target: string, dirs: readonly Dir[]): boolean =>
		dirs.some((from) => {
			const dir = from ?? null;
			const key = JSON.stringify([target, dir]);
			let result = judged.get(key);
			if (result === undefined) {
				result =
					targetProblem({ word: target, glob: false }, ctx.cwd, dir, scratchOf(ctx)) === want &&
					(want === "protected"
						? !isSubagentArtifactPath(resolvePath(target, dir ?? ctx.cwd), ctx)
						: !inRunDir(target, ctx, dir, true) && !autoWritableWord(target, ctx, dir));
				judged.set(key, result);
			}
			return result;
		});
	return (places ?? targets.map((target) => ({ target, dirs: line })))
		.filter(({ target, dirs }) => target !== "/dev/null" && outside(target, dirs))
		.map(({ target }) => target);
}

/**
 * The `>`-class redirect targets of a line the lexer can't read, found in the text: `>`, `>>`, `&>`, `>|`, `N>`,
 * with the quotes removed from the target. Input (`<`) is not one. A quoted `>` counts too (fails closed).
 */
function redirectTextTargets(command: string): string[] {
	const targets: string[] = [];
	for (const match of command.matchAll(/(?:^|[\s;&|(`])(?:\d*|&)>>?\|?\s*([^\s;&|<>()`]+)/g)) {
		const target = (match[1] ?? "").replace(/['"]/g, "");
		if (target !== "") targets.push(target);
	}
	return targets;
}
