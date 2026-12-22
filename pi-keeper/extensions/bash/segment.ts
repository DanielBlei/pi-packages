import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { SHELL_RESERVED_WORDS } from "../modes/command-names.ts";
import { FILE_WRITERS, GLOB_SENSITIVE_COMMANDS, OUTPUT_WRITERS } from "../modes/write-flags.ts";
import { READ_ONLY_BASH_COMMANDS, READ_ONLY_PACKAGE_SUBCOMMANDS } from "../modes/read-only-commands.ts";
import {
	canonicalize,
	expandHome,
	isInProject,
	isInside,
	isInsideScratch,
	isProtectedPath,
	isRemoval,
	isSecretFile,
	otherUserTilde,
	ownScratch,
	realpathLoose,
	resolvePath,
	type Scratch,
	type Segment,
} from "./paths.ts";
import { DOTDOT, climbsThroughLink, hasSubstitution, tokenize } from "./tokenizer.ts";
import { ASSIGNMENT, isSafeEnvVar, maskForAnalysis, stripPrefixes } from "./prefix.ts";
import { isRunnerName, type PathContext } from "./scan.ts";
import {
	AWK_COMMANDS,
	awkBlocker,
	execBlock,
	execFlag,
	globReason,
	plain,
	sedBlocker,
	shortWord,
	writeBlock,
	writeFlagReason,
	type Blocker,
	type Target,
} from "./git-and-flags.ts";
import {
	HOSTNAME_READ_FLAGS,
	SECRET_ENV_NAME,
	SHELL_SYNTAX_WORDS,
	XARGS_UNTRUSTED,
	containerBlocker,
	ghBlocker,
	kubectlBlocker,
} from "./tool-blockers.ts";
import { fileWriterTargets, namedWriteTargets, scanOptions, xxdOperands } from "./option-targets.ts";
import {
	COPIERS,
	cdIntoScratch,
	flagBlocker,
	isShellSyntaxCheck,
	landingTargets,
	scratchForWriter,
	scratchWriteOk,
	uniqBlocker,
} from "./write-targets.ts";
import { CURL_FETCH_DISQUALIFIERS, FETCH_SENDING_FLAGS, outputWriterTargets, urlHost } from "./fetch.ts";
import { foreignGitDir, gitBlocker, gitSubcommandStart, inGrantedRepo, rtkBlocker } from "./git-repos.ts";
import { runsAtHome, stepDirs, type Dir, type DirState } from "./walk.ts";

/** Why a command on the read-only list isn't read-only with these arguments. */
function listedBlocker(
	root: string,
	args: string[],
	argGlobs: boolean[],
	cwd: string | undefined,
	dir: string | undefined,
	scratch: Scratch | undefined,
	gitRepos: readonly string[] | undefined,
): Blocker | undefined {
	switch (root) {
		case "git":
			return gitBlocker(args, cwd, "git", gitRepos);
		case "xxd":
			// an outfile is a write target above; `-r` turns a dump back into bytes
			return xxdOperands(args, argGlobs).revert ? plain("`xxd -r` isn't on the read-only list") : undefined;
		case "rtk":
			return rtkBlocker(args, argGlobs, cwd, gitRepos);
		case "node":
			if (args.length > 0 && args.every((a) => a === "--version" || a === "-v")) return undefined;
			return plain(
				args[0] !== undefined && !args[0].startsWith("-")
					? "`node` runs code in a file that is not read, so what it changes is unknown (python files are read)"
					: "`node` runs code (only `node --version` is read-only)",
			);
		case "npm":
		case "pnpm":
		case "yarn":
			// npm hides tokens, so `config list` and `config get <key>` only print; a key that names a credential asks
			if (
				root === "npm" &&
				args[0] === "config" &&
				(args[1] === "list" || (args[1] === "get" && args.slice(2).every((a) => !a.startsWith("-") && !SECRET_ENV_NAME.test(a))))
			)
				return undefined;
			return args[0] !== undefined && (READ_ONLY_PACKAGE_SUBCOMMANDS[root] ?? []).includes(args[0])
				? undefined
				: plain(`\`${[root, args[0]].filter(Boolean).join(" ")}\` isn't a read-only ${root} command`);
		case "cd":
			// judged from the session cwd as well as where it runs, so `cd a && cd ..` still counts; a cd into a git repo
			// the user granted (inGrantedRepo) is no blocker, so git there can be judged
			return cwd !== undefined &&
				args.length === 1 &&
				([cwd, dir ?? cwd].every((from) => isInside(resolvePath(args[0], from), resolve(cwd))) ||
					cdIntoScratch(args[0], dir ?? cwd, scratch) ||
					inGrantedRepo(resolvePath(args[0], dir ?? cwd), gitRepos))
				? undefined
				: plain("`cd` leaves the working directory");
		case "crontab":
			return args.length === 1 && args[0] === "-l"
				? undefined
				: plain("`crontab` changes the scheduled jobs (only `crontab -l` is read-only)");
		case "uniq":
			return uniqBlocker(args);
		case "gh":
			return ghBlocker(args);
		case "kubectl":
		case "oc":
			return kubectlBlocker(root, args);
		case "docker":
		case "podman":
			return containerBlocker(root, args);
		case "env":
			// `env` alone prints every variable, credentials included; with arguments it sets variables or runs a command
			return args.length === 0
				? plain("`env` prints the whole environment, including credentials")
				: execBlock("`env` with arguments runs a command");
		case "printenv": {
			if (!args.every((a) => a === "-0" || a === "--null" || /^[A-Za-z_][A-Za-z0-9_]*$/.test(a)))
				return plain("`printenv` with options that can't be checked");
			const names = args.filter((a) => !a.startsWith("-"));
			if (names.length === 0) return plain("`printenv` prints the whole environment, including credentials");
			const secret = names.find((n) => SECRET_ENV_NAME.test(n));
			return secret === undefined ? undefined : plain(`\`printenv ${secret}\` prints a credential`);
		}
		case "hostname":
			return args.every((a) => HOSTNAME_READ_FLAGS.has(a)) ? undefined : execBlock("`hostname` with arguments can change the hostname");
		default:
			return undefined;
	}
}

/**
 * Why one simple command isn't read-only, or undefined when it is. The
 * single source of truth for read-only detection: isReadOnlySegment and
 * the dialog's "Why" line both come from here.
 */
export function segmentBlocker(
	segment: Segment,
	cwd: string | undefined,
	scratch?: Scratch,
	viaXargs = false,
	dir?: string,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
): Blocker | undefined {
	const stripped = stripPrefixes(segment.argv, segment.globs, true);
	if (stripped === null) {
		const name = segment.argv.map((w) => ASSIGNMENT.exec(w)?.[1]).find((n) => n !== undefined && !isSafeEnvVar(n));
		return plain(
			`sets \`${name ?? "a variable"}=…\` (only known-safe variables, or a literal lowercase variable used later in the same command, keep a command read-only)`,
		);
	}
	// xargs appends words read from stdin, so the arguments seen here are not the ones that run
	viaXargs ||= segment.argv.slice(0, segment.argv.length - stripped.argv.length).includes("xargs");
	// a 1:1 rtk proxy is analysed as the real command (`rtk npm test` → `npm test`)
	const canon = canonicalize(stripped.argv);
	if (canon.length !== stripped.argv.length) {
		return segmentBlocker(
			{ argv: canon, globs: stripped.globs.slice(stripped.argv.length - canon.length) },
			cwd,
			scratch,
			viaXargs,
			dir,
			fetchHosts,
			gitRepos,
		);
	}
	const [root, ...args] = stripped.argv;
	const argGlobs = stripped.globs.slice(1);
	if (root === undefined) return plain("has no command after its prefixes");
	if (root === "command") return args[0] === "-v" || args[0] === "-V" ? undefined : plain("`command` runs another command");
	if (SHELL_SYNTAX_WORDS.has(root)) return plain("uses a shell loop, conditional or function, which can't be checked");
	if (!viaXargs && scratchWriteOk(root, args, argGlobs, scratch, dir)) return undefined;
	if (isShellSyntaxCheck(basename(root), args, argGlobs)) return undefined;
	// exec flags first: a remembered prefix (`tar`, `rsync`) must not cover them
	const execName = basename(root);
	const exec = execFlag(execName, args);
	if (exec !== undefined) return execBlock(writeFlagReason(execName, exec));
	// git's own exec refusals (`-c`, `--exec-path`) come first too: a write target must not stand in for them
	if (root === "git") {
		const git = gitBlocker(args, cwd, "git", gitRepos);
		if (git?.effect === "exec") return git;
	}
	// writers outside the two tables: judged by the paths they name, so a rule covers them only inside the project
	const named = namedWriteTargets(execName, args, argGlobs);
	if (named !== undefined) return writeBlock(`\`${execName}\` isn't on the read-only list`, execName, named);
	if (execName === "sed") {
		// also `/usr/bin/sed`: a saved `sed` rule must never cover exec-capable sed
		const sedGlob = args.find((_, k) => argGlobs[k]);
		if (sedGlob !== undefined) return execBlock(globReason("sed", sedGlob));
		const sed = sedBlocker(args);
		if (sed !== undefined) return sed;
	}
	// awk is an interpreter (never remembered), but a program that can't reach outside counts as a read
	if (AWK_COMMANDS.has(execName)) return awkBlocker(args, argGlobs);
	if (Object.hasOwn(FILE_WRITERS, execName)) {
		const generic = `\`${execName}\` isn't on the read-only list`;
		const label = execName === "cp" && args.includes("--remove-destination") ? "cp --remove-destination" : execName;
		const blocker = writeBlock(generic, label, fileWriterTargets(execName, args, argGlobs));
		return COPIERS.has(execName) ? { ...blocker, copy: { name: execName, args, globs: argGlobs } } : blocker;
	}
	if (Object.hasOwn(OUTPUT_WRITERS, execName)) {
		// a GET to a host the user allowed, printed to stdout: a read, not a write
		if (!viaXargs && fetchHost(execName, args, argGlobs, fetchHosts) !== undefined) return undefined;
		const generic = `\`${execName}\` isn't on the read-only list`;
		const targets = outputWriterTargets(execName, args, argGlobs);
		// nothing written (`curl URL` to stdout, `tar -t`): a plain blocker, a rule covers it anywhere
		return targets !== null && targets.length === 0 ? plain(generic) : writeBlock(generic, execName, targets);
	}
	if (!READ_ONLY_BASH_COMMANDS.includes(root)) return plain(`\`${root}\` isn't on the read-only list`);
	const glob = args.find((_, k) => argGlobs[k]);
	if (GLOB_SENSITIVE_COMMANDS.has(root) && glob !== undefined) return execBlock(globReason(root, glob));
	const flagged = flagBlocker(root, args, root);
	if (flagged !== undefined) return flagged;
	// these are read-only only for the exact arguments seen: words from xargs' stdin could add -C, -H, -X, a name to print, ...
	if (viaXargs && XARGS_UNTRUSTED.has(root)) return plain(`\`${root}\` run through xargs gets arguments that can't be checked`);

	return listedBlocker(root, args, argGlobs, cwd, dir, scratch, gitRepos);
}

/**
 * The host of a curl/wget command that only fetches: GET or HEAD, every URL
 * on `granted`, nothing sent besides the URL (no body,
 * upload, cookie file, proxy or resolve override) and the response printed,
 * not saved (curl without an output flag, `wget -O -`). undefined when it is
 * anything else, so the caller judges it as before. A GET still carries its
 * URL, which is why only hosts the user allowed qualify, never "any host".
 */
export function fetchHost(
	name: string,
	args: readonly string[],
	globs: readonly boolean[],
	granted: readonly string[] = [],
): string | undefined {
	if (name !== "curl" && name !== "wget") return undefined;
	const scan = scanOptions(OUTPUT_WRITERS[name], args, globs);
	if (scan === null) return undefined;
	const disqualifiers = name === "curl" ? CURL_FETCH_DISQUALIFIERS : FETCH_SENDING_FLAGS[name];
	if (disqualifiers.some((flag) => scan.present.has(flag))) return undefined;
	// `@file` on a curl value flag reads a local file and sends it (`-H @creds.json`)
	if (name === "curl") {
		const spec = OUTPUT_WRITERS.curl;
		for (const [flag, values] of scan.values) {
			const valued = flag.startsWith("--") ? spec.valueLongs.includes(flag.slice(2)) : spec.valueFlags.includes(flag[1]);
			if (valued && values.some((v) => v.word.startsWith("@"))) return undefined;
		}
	}
	const method = [...(scan.values.get("-X") ?? []), ...(scan.values.get("--request") ?? []), ...(scan.values.get("--method") ?? [])];
	if (method.some((m) => !/^(GET|HEAD)$/i.test(m.word))) return undefined;
	const targets = outputWriterTargets(name, [...args], [...globs]);
	if (targets === null || !targets.every((t) => !t.glob && (t.word === "-" || HARMLESS_DEVICES.has(t.word)))) return undefined;
	const urls = [...scan.operands, ...(scan.values.get("--url") ?? [])];
	if (urls.length === 0) return undefined;
	const allowed = new Set(granted.map((h) => h.toLowerCase()));
	let host: string | undefined;
	for (const url of urls) {
		const h = url.glob ? undefined : urlHost(url.word);
		if (h === undefined || !allowed.has(h)) return undefined;
		host ??= h;
	}
	return host;
}

export type TargetProblem = "unchecked" | "outside" | "protected" | "secret";

/** Devices a command may name as a target without leaving the project. */
export const HARMLESS_DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

/**
 * Where the kernel lands for a path whose `..` follows links, whether or not the file exists yet. A dangling
 * link stays as it is (isProtectedPath reads where it points).
 */
export function landsAt(path: string, base: string): string {
	let at = "/";
	for (const part of (path.startsWith("/") ? path : `${base}/${path}`).split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			at = dirname(at);
			continue;
		}
		at = join(at, part);
		try {
			if (lstatSync(at).isSymbolicLink()) at = realpathSync(at);
		} catch {
			// missing, or a dangling link
		}
	}
	return at;
}

/**
 * Whether one write target stays inside the project: a literal word (no
 * `$`, glob, brace expansion, `~user`, `..`), resolving by realpath of the
 * nearest existing ancestor inside the cwd or the scratch dir, and neither
 * a protected path nor a secret file. `dir` is where the command runs
 * (undefined = the cwd, null = unknown after an unresolvable `cd`). A
 * leading `~` resolves to home and is judged like any path.
 */
export function targetProblem(
	target: Target,
	cwd: string | undefined,
	dir: string | null | undefined,
	scratch: Scratch | undefined,
): TargetProblem | undefined {
	if (target.remote === true) return "outside";
	if (HARMLESS_DEVICES.has(target.word)) return undefined;
	if (otherUserTilde(target.word)) return "outside";
	if (cwd === undefined) return "unchecked";
	const where = dir === undefined ? cwd : (dir ?? undefined);
	// `~` and `~<current user>` are the home dir and `~+` the directory the command runs in: judged as the paths they stand for
	if (target.word.startsWith("~+") && where === undefined) return "unchecked";
	const word = expandHome(target.word, homedir(), where);
	if (target.glob || word === "" || /[$`]/.test(word)) return "unchecked";
	if (where === undefined && !/^[/~]/.test(word)) return "unchecked";
	const resolved = resolvePath(word, where ?? "/");
	const inScratch = scratch !== undefined && isInsideScratch(resolved, scratch) && !climbsThroughLink(word, where ?? "/");
	const ctx: PathContext = { cwd: where ?? cwd, scratchDir: ownScratch(scratch), sharedScratch: typeof scratch === "object" };
	// `..` from a subfolder to elsewhere in the repository, through no link, is judged like any project path
	if (DOTDOT.test(word) && (isInside(resolved, resolve(cwd)) || !isInProject(resolved, cwd) || climbsThroughLink(word, where ?? "/"))) {
		// a `..` does not hide a protected path, whether it is read as text or as the kernel follows it
		const physical = climbsThroughLink(word, where ?? "/") ? landsAt(word, where ?? "/") : undefined;
		if (
			(isProtectedPath(resolved, ctx) || (physical !== undefined && isProtectedPath(physical, ctx))) &&
			(inScratch || isInside(resolved, resolve(cwd)) || isInProject(physical ?? resolved, cwd))
		)
			return "protected";
		// symlinks make `a/../b` unknowable; one that leaves the project anyway is just outside
		return inScratch || isInside(resolved, resolve(cwd)) ? "unchecked" : "outside";
	}
	const real = realpathLoose(resolved);
	if (!isInProject(real, cwd) && !inScratch) return "outside";
	if (isProtectedPath(resolved, ctx) || isProtectedPath(real, ctx)) return "protected";
	if (isSecretFile(resolved, { cwd: ctx.cwd }) || isSecretFile(real, { cwd: ctx.cwd })) return "secret";
	return undefined;
}

const PROBLEM_TEXT: Record<TargetProblem, string> = {
	unchecked: "target",
	outside: "writes outside the working directory:",
	protected: "writes a protected path:",
	secret: "writes a secret file:",
};

/**
 * Why a write-effect blocker's targets don't pass the project check, or
 * undefined when every target does (or the blocker doesn't write). Unknown
 * targets give the blocker's own reason.
 */
export function writeProblem(
	blocker: Blocker,
	cwd: string | undefined,
	dir: string | null | undefined,
	scratch: Scratch | undefined,
): string | undefined {
	if (blocker.effect !== "write") return undefined;
	const targets = blocker.targets;
	if (targets === undefined || targets === null || targets.length === 0) return blocker.reason;
	const label = blocker.label ?? "command";
	const judged = scratchForWriter(blocker.label, scratch);
	const landed = landingTargets(blocker, cwd, dir, scratch);
	if (landed.throughLinks !== undefined) {
		const { path, why } = landed.throughLinks;
		const where = `\`${shortWord(path)}\``;
		return why === "links"
			? `\`${label}\` copies onto links in ${where}`
			: `\`${label}\` copies onto ${where}, too large or unreadable to check for links`;
	}
	for (const target of [...targets, ...landed.extra]) {
		const problem = targetProblem(target, cwd, dir, judged);
		if (problem === undefined) continue;
		const word = `\`${shortWord(target.word)}\``;
		return problem === "unchecked" ? `\`${label}\` target ${word} can't be checked` : `\`${label}\` ${PROBLEM_TEXT[problem]} ${word}`;
	}
	return undefined;
}

/** The blocker's reason, naming the failing target when that is why no rule covers it. */
export function reasonOf(blocker: Blocker, cwd: string | undefined, dir: string | null | undefined, scratch: Scratch | undefined): string {
	return writeProblem(blocker, cwd, dir, scratch) ?? blocker.reason;
}

/**
 * The directories each segment of a tokenized line may run in, starting from `cwd`. The first is where it runs
 * when every `cd` worked (what write targets and read-only checks are judged from); the rest follow a failed one.
 */
export function segmentDirs(segments: readonly Segment[], cwd: Dir): Dir[][] {
	const state: DirState = { dirs: [cwd], made: new Set() };
	return segments.map((segment) => {
		const before = state.dirs;
		stepDirs(canonicalize(stripPrefixes(segment.argv, segment.globs, false)?.argv ?? []), state);
		return before;
	});
}

/**
 * The effect of each simple command of `command` (see Blocker): "read-only",
 * "plain" (just not on the list), "write" or "exec". undefined when the
 * command can't be parsed. For tests and diagnostics.
 */
export function commandEffects(
	command: string,
	cwd?: string,
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
): Array<"read-only" | "plain" | "write" | "exec"> | undefined {
	const tokens = tokenize(maskForAnalysis(command.trim(), scratch), scratch);
	return tokens
		?.map((segment) => segmentBlocker(segment, cwd, scratch, false, undefined, fetchHosts, gitRepos))
		.map((b) => (b === undefined ? "read-only" : (b.effect ?? "plain")));
}

export function isReadOnlySegment(
	segment: Segment,
	cwd: string | undefined,
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	dir?: string,
): boolean {
	return segmentBlocker(segment, cwd, scratch, false, dir, fetchHosts, gitRepos) === undefined;
}

export function rootOf(segment: Segment): string | undefined {
	return stripPrefixes(segment.argv, segment.globs, false)?.argv[0];
}

/** The reason shown for a line `tokenize` rejected. */
export function unparseableReason(command: string): string {
	if (hasSubstitution(command)) return "uses command substitution (`$(…)`), which can't be checked";
	// quoted text can't trigger the remaining rejections
	const unquoted = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
	if (unquoted.includes("<")) return "reads from a heredoc or input redirect";
	if (unquoted.includes("(") || unquoted.includes(")")) return "uses a subshell or process substitution";
	if (unquoted.includes(">")) return "writes output to a file (only /dev/null or a file in the scratch dir is allowed)";
	return "can't be parsed safely (unbalanced quotes or an empty command)";
}

/**
 * True when a git (or `rtk git`) command runs after a `cd` into another
 * directory that is outside the cwd, can't be resolved, or sits in a nested
 * repo: that repo's hooks and config (fsmonitor) would run. A `cd` into a
 * plain subdirectory of the same repo is fine.
 */
export function gitRunsInOtherRepo(segments: Segment[], cwd: string, checkRepoFlags = true, gitRepos?: readonly string[]): boolean {
	const dirs = segmentDirs(segments, cwd);
	return segments.some((segment, k) => {
		const stripped = stripPrefixes(segment.argv, segment.globs, true);
		const [root, ...args] = canonicalize(stripped?.argv ?? []);
		if (root === undefined || basename(root) !== "git") return false;
		// -C / --git-dir / --work-tree left after normalization point at another repo
		const flags = args.slice(
			0,
			Math.max(
				0,
				args.findIndex((x) => !x.startsWith("-")),
			),
		);
		if (checkRepoFlags && flags.some((f) => f === "-C" || /^--(git-dir|work-tree)(=|$)/.test(f))) return true;
		const [dir] = dirs[k];
		return dir === undefined || (dir !== cwd && foreignGitDir(dir, cwd, gitRepos));
	});
}

/**
 * Rewrites `git -C <dir> <sub>` segments (also `rtk git -C …`) to `git <sub>`
 * where gitSubcommandStart allows it, tracking `cd` like gitRunsInOtherRepo,
 * so prefixes and coverage treat them as the plain command.
 */
export function normalizeGitSegments(segments: Segment[], cwd: string | undefined, gitRepos?: readonly string[]): Segment[] {
	const dirs = segmentDirs(segments, cwd);
	return segments.map((segment, k) => {
		const stripped = stripPrefixes(segment.argv, segment.globs, true);
		if (stripped === null) return segment;
		const argv = canonicalize(stripped.argv);
		const globs = stripped.globs.slice(stripped.argv.length - argv.length);
		const start = gitSubcommandStart(argv, globs, dirs[k][0], cwd, gitRepos);
		return start === undefined ? segment : { argv: [argv[0], ...argv.slice(start)], globs: [globs[0], ...globs.slice(start)] };
	});
}

/**
 * One simple command starts with a remembered prefix (or equals an exact
 * rule). Removals never are covered. Exec-effect commands (`sed -f`, `git
 * -c`, `find -exec`; see Blocker) never are. Write-effect ones (`sed -i`,
 * `sort -o`, `git log --output=x`, `cp`, `tee`) are covered only when every
 * target stays in the project (targetProblem), by exact rules too. `dir`:
 * where the segment may run (default the cwd). A command run in an unknown or
 * outside directory is never covered (see runsAtHome).
 */
export function isCoveredSegment(
	segment: Segment,
	prefixes: readonly (readonly string[])[],
	cwd: string | undefined,
	exact: readonly (readonly string[])[] = [],
	scratch?: Scratch,
	dirs: readonly Dir[] = [cwd],
	gitRepos?: readonly string[],
): boolean {
	const stripped = stripPrefixes(segment.argv, segment.globs, true);
	if (stripped === null || isRemoval(stripped.argv)) return false;
	// a keyword that starts the unit (`do`, `for`, `then`) is never the command a rule names
	if (SHELL_RESERVED_WORDS.has(stripped.argv[0] ?? "")) return false;
	const blocker = segmentBlocker(segment, cwd, scratch, false, undefined, undefined, gitRepos);
	if (
		blocker?.effect === "exec" ||
		(blocker !== undefined && dirs.some((dir) => writeProblem(blocker, cwd, dir ?? null, scratch) !== undefined))
	)
		return false;
	// compare canonical forms: `git add` covers `rtk git add` and vice versa
	const argv = canonicalize(stripped.argv);
	if (!runsAtHome(argv, dirs, cwd, scratch, gitRepos)) return false;
	if (
		exact.some((raw) => {
			const e = canonicalize(raw);
			return e.length === argv.length && e.every((t, k) => argv[k] === t);
		})
	)
		return true;
	return prefixes.some((raw) => {
		const p = canonicalize(raw);
		// a prefix headed by a runner (`exec`, `ionice`) would cover whatever it launches: it never covers
		return !isRunnerName(basename(p[0] ?? "")) && p.length <= argv.length && p.every((t, k) => argv[k] === t);
	});
}
