/** Remembered command prefixes and the pattern ladder. */

import { basename } from "node:path";
import {
	COMMAND_ARITY,
	MULTI_COMMAND_TOOLS,
	NEVER_RULE_ROOTS,
	PRIVILEGE_COMMANDS,
	RTK_RUNNERS,
	RUNNER_SUBCOMMANDS,
	isInterpreterName,
} from "../modes/command-names.ts";
import { MAX_COMMAND_LENGTH, canonicalize, gitRepoRootOf, isRemoval, scratchOf, type Scratch } from "./paths.ts";
import { tokenize } from "./tokenizer.ts";
import { maskForAnalysis, stripPrefixes } from "./prefix.ts";
import { isPrivilegedUnit, isRunnerName, type PathContext } from "./scan.ts";
import { foreignGitDir } from "./git-repos.ts";
import { runsAtHome, walkUnits } from "./walk.ts";
import {
	gitRunsInOtherRepo,
	isCoveredSegment,
	isReadOnlySegment,
	normalizeGitSegments,
	segmentBlocker,
	segmentDirs,
	writeProblem,
} from "./segment.ts";
import { isDangerousUnit } from "./places.ts";
import { gitInOtherRepoAfterCd } from "./read-access.ts";

// ---------------------------------------------------------------------------
// Remembered command prefixes ("Yes, and always allow <command>")
// ---------------------------------------------------------------------------

/**
 * Prefixes to remember for "Yes, and always allow" — one per simple command that
 * is not already read-only (`rtk grep x && npm test` → [["npm","test"]]).
 * undefined when remembering must not be offered: unparseable commands,
 * removals (`rm`, `git rm`), interpreters/runners (a remembered `python`
 * or `find` allows anything), privilege escalation, dangerous commands, a
 * multi-command tool with no subcommand (or flags before it), or a runner
 * script that is an interpreter. Also undefined for an exec-effect segment
 * and for a write-effect one (`sed -i`, `cp`, `tee`) with a target that is
 * outside the project or can't be checked: the rule would never cover it.
 */
export function deriveCommandPrefixes(command: string, ctx: PathContext): string[][] | undefined {
	const trimmed = command.trim();
	if (trimmed.length > MAX_COMMAND_LENGTH) return undefined;
	const tokens = tokenize(maskForAnalysis(trimmed, scratchOf(ctx)), scratchOf(ctx));
	if (tokens === null) return undefined;
	const segments = normalizeGitSegments(tokens, ctx.cwd, ctx.gitRepos);
	// a remembered `cd` never lifts a git run in another repo: only a repo grant does (CD_GIT_REASON)
	if (gitInOtherRepoAfterCd(tokens, segments, ctx.cwd, ctx.gitRepos)) return undefined;
	const dirs = segmentDirs(tokens, ctx.cwd);
	const prefixes: string[][] = [];
	for (const [k, segment] of segments.entries()) {
		const blocker = segmentBlocker(segment, ctx.cwd, scratchOf(ctx), false, undefined, undefined, ctx.gitRepos);
		if (blocker === undefined) continue;
		// exec can't be covered; a write is offered only when this call's targets stay in the project
		if (blocker.effect === "exec" || writeProblem(blocker, ctx.cwd, dirs[k][0] ?? null, scratchOf(ctx)) !== undefined) return undefined;
		const stripped = stripPrefixes(segment.argv, segment.globs, true);
		if (stripped === null || stripped.argv.length === 0) return undefined;
		// a rule never covers a command run elsewhere, so none is offered for it
		if (!runsAtHome(canonicalize(stripped.argv), dirs[k], ctx.cwd, scratchOf(ctx), ctx.gitRepos)) return undefined;
		if (isDangerousUnit(stripped.argv, ctx, ctx.cwd) || isPrivilegedUnit(stripped.argv)) return undefined;
		const prefix = prefixFor(stripped.argv);
		if (prefix === undefined) return undefined;
		if (!prefixes.some((p) => p.join(" ") === prefix.join(" "))) prefixes.push(prefix);
	}
	return prefixes.length > 0 ? prefixes : undefined;
}

/** Label suffix for rules that only cover writes inside the project. */
const INSIDE_ONLY = " (inside the project only)";

/**
 * " (inside the project only)" when a segment of `command` that needs a rule
 * writes files (write effect: `sed -i`, `sort -o`, `cp`, `tee`, ...), else
 * "": such a rule covers it only while every target stays in the project.
 */
export function scopeSuffix(command: string, ctx: PathContext): string {
	const tokens = tokenize(maskForAnalysis(command.trim(), scratchOf(ctx)), scratchOf(ctx));
	if (tokens === null) return "";
	return normalizeGitSegments(tokens, ctx.cwd, ctx.gitRepos).some(
		(segment) => segmentBlocker(segment, ctx.cwd, scratchOf(ctx), false, undefined, undefined, ctx.gitRepos)?.effect === "write",
	)
		? INSIDE_ONLY
		: "";
}

/** One choice of the "different command pattern" picker. */
export interface PatternChoice {
	label: string;
	/** Canonical tokens; with `exact` the whole command must equal them, else they are a prefix. */
	tokens: string[];
	exact: boolean;
}

/** Words that survive a round trip through a `Bash(...)` rule: no whitespace, quotes, expansion or wildcards. */
const RULE_SAFE_WORD = /^[^\s;&|<>()$`"'\\*?[\]{}]+$/;

/**
 * Patterns the user may pick for the one simple command that needs approval,
 * narrowest first: the exact command (the only flag-level choice; prefix
 * matching on flags is unsound: `tsc --noEmit *` would cover `--outDir x`),
 * then token prefixes from the arity prefix down to the root. Prefixes hold
 * no flags and pass isRememberablePrefix; a shorter prefix whose next token
 * runs programs (`npm *` for `npm run build`) is left out. Shorter than the
 * arity prefix is marked `(broad)`. undefined when the command is compound
 * (several segments need approval), can't be remembered (see
 * deriveCommandPrefixes), or never covered: exec-effect (`sed -f`) or a
 * write whose targets leave the project (`sed -i … /etc/hosts`). Labels of
 * write commands end in " (inside the project only)".
 */
export function patternLadder(command: string, ctx: PathContext): PatternChoice[] | undefined {
	const derived = deriveCommandPrefixes(command, ctx);
	if (derived === undefined || derived.length !== 1) return undefined;
	const trimmed = command.trim();
	const tokens = tokenize(maskForAnalysis(trimmed, scratchOf(ctx)), scratchOf(ctx));
	if (tokens === null) return undefined;
	const dirs = segmentDirs(tokens, ctx.cwd);
	const needing = normalizeGitSegments(tokens, ctx.cwd, ctx.gitRepos).flatMap((segment, k) =>
		isReadOnlySegment(segment, ctx.cwd, scratchOf(ctx), undefined, ctx.gitRepos, dirs[k][0])
			? []
			: [{ segment, dir: dirs[k][0] ?? null, dirs: dirs[k] }],
	);
	if (needing.length !== 1) return undefined;
	const blocker = segmentBlocker(needing[0].segment, ctx.cwd, scratchOf(ctx), false, undefined, undefined, ctx.gitRepos);
	const stripped = stripPrefixes(needing[0].segment.argv, needing[0].segment.globs, true);
	if (
		stripped === null ||
		blocker?.effect === "exec" ||
		(blocker !== undefined && writeProblem(blocker, ctx.cwd, needing[0].dir, scratchOf(ctx)) !== undefined) ||
		!runsAtHome(canonicalize(stripped.argv), needing[0].dirs, ctx.cwd, scratchOf(ctx), ctx.gitRepos)
	)
		return undefined;
	const suffix = blocker?.effect === "write" ? INSIDE_ONLY : "";
	const argv = canonicalize(stripped.argv);
	const globs = stripped.globs.slice(stripped.argv.length - argv.length);
	const prefix = canonicalize(derived[0]);
	const choices: PatternChoice[] = [];
	if (argv.every((w, k) => RULE_SAFE_WORD.test(w) && globs[k] !== true) && isRememberableExact(argv)) {
		choices.push({ label: `\`${argv.join(" ")}\` (exactly)${suffix}`, tokens: argv, exact: true });
	}
	for (let len = prefix.length; len >= 1; len--) {
		const candidate = prefix.slice(0, len);
		if (len < prefix.length && RUNNER_SUBCOMMANDS.has(prefix[len])) continue;
		if (candidate.some((t) => t.startsWith("-") || !RULE_SAFE_WORD.test(t)) || !isRememberablePrefix(candidate)) continue;
		choices.push({
			label: `\`${candidate.join(" ")} *\`${len < prefix.length ? " (broad)" : ""}${suffix}`,
			tokens: candidate,
			exact: false,
		});
	}
	return choices.length > 0 ? choices : undefined;
}

/**
 * The token form an exact rule for `command` needs (the same form
 * isCoveredSegment compares against): the one segment needing approval,
 * stripped of safe wrappers and canonicalized. Undefined when no single
 * exact rule can cover the command: it is compound (several segments need
 * approval), can't be tokenized, has an exec effect, its writes leave the
 * project, or a token can't appear in a rule body (a quoted argument with
 * spaces). Whether the tokens also pass the rule-file checks
 * (isRememberableExact, the body regex) is parseRule's call.
 */
export function exactRuleTokens(command: string, ctx: PathContext): string[] | undefined {
	const trimmed = command.trim();
	if (trimmed === "") return undefined;
	const tokens = tokenize(maskForAnalysis(trimmed, scratchOf(ctx)), scratchOf(ctx));
	if (tokens === null) return undefined;
	const dirs = segmentDirs(tokens, ctx.cwd);
	const needing = normalizeGitSegments(tokens, ctx.cwd, ctx.gitRepos).flatMap((segment, k) =>
		isReadOnlySegment(segment, ctx.cwd, scratchOf(ctx), undefined, ctx.gitRepos, dirs[k][0])
			? []
			: [{ segment, dir: dirs[k][0] ?? null, dirs: dirs[k] }],
	);
	if (needing.length !== 1) return undefined;
	const blocker = segmentBlocker(needing[0].segment, ctx.cwd, scratchOf(ctx), false, undefined, undefined, ctx.gitRepos);
	const stripped = stripPrefixes(needing[0].segment.argv, needing[0].segment.globs, true);
	// removals never get a rule (privilege and the file-format checks are parseRule's call)
	if (
		stripped === null ||
		isRemoval(stripped.argv) ||
		blocker?.effect === "exec" ||
		(blocker !== undefined && writeProblem(blocker, ctx.cwd, needing[0].dir, scratchOf(ctx)) !== undefined) ||
		!runsAtHome(canonicalize(stripped.argv), needing[0].dirs, ctx.cwd, scratchOf(ctx), ctx.gitRepos)
	)
		return undefined;
	const argv = canonicalize(stripped.argv);
	// a token with spaces or shell characters (a quoted argument) can't be
	// written as a rule body that tokenizes back to the same command
	if (!argv.every((word) => RULE_SAFE_WORD.test(word))) return undefined;
	return argv;
}

/**
 * Prefixes to pre-approve for the shell commands a plan says it will run:
 * deriveCommandPrefixes per command (rtk canonicalized), dropping what can't
 * be remembered (dangerous, privileged, removals, interpreters,
 * unparseable) and read-only commands, deduped.
 */
export function planCommandPrefixes(commands: readonly string[], ctx: PathContext): string[][] {
	const out: string[][] = [];
	for (const command of commands) {
		if (typeof command !== "string") continue;
		for (const prefix of deriveCommandPrefixes(command, ctx) ?? []) {
			if (!out.some((p) => p.join(" ") === prefix.join(" "))) out.push(prefix);
		}
	}
	return out;
}

/**
 * Prefix to remember for one simple command (see deriveCommandPrefixes), in
 * canonical form: `rtk git commit -m x` and `git commit -m x` both give
 * `["git","commit"]`. Depth comes from COMMAND_ARITY (default: the command
 * alone). undefined when a flag falls inside the arity window
 * (`git -C x commit`: prefixes match token-wise from the start, so it would
 * never match) or the command has fewer tokens than its arity (`gh pr`
 * would be broader than the table intends).
 */
function prefixFor(command: string[]): string[] | undefined {
	if (NEVER_RULE_ROOTS.has(command[0] ?? "")) return undefined;
	const argv = canonicalize(command);
	const [root, ...args] = argv;
	if (root === undefined || isRemoval(argv)) return undefined;
	const name = basename(root);
	if (isInterpreterName(name) || isRunnerName(name) || PRIVILEGE_COMMANDS.has(name)) return undefined;

	if (name === "rtk") {
		// not a 1:1 proxy: remember the rtk form (`rtk test cargo test`, `rtk read`)
		const sub = args[0];
		if (sub === undefined || sub.startsWith("-") || sub === "run") return undefined;
		if (!RTK_RUNNERS.has(sub)) {
			const inner = prefixFor(args);
			return inner === undefined ? undefined : [root, ...inner];
		}
		const inner = prefixFor(args.slice(1));
		return inner === undefined ? undefined : [root, sub, ...inner];
	}

	let arity = 1;
	for (let len = Math.min(argv.length, 3); len >= 1; len--) {
		const key = [name, ...argv.slice(1, len)].join(" ");
		if (Object.hasOwn(COMMAND_ARITY, key)) {
			arity = COMMAND_ARITY[key];
			break;
		}
	}
	// `docker exec`/`kubectl exec`/`npm exec` take a program: the program joins the prefix
	if (arity === 2 && RUNNER_SUBCOMMANDS.has(args[0] ?? "")) arity = 3;
	if (argv.length < arity) return undefined;
	const prefix = argv.slice(0, arity);
	if (prefix.slice(1).some((t) => t.startsWith("-"))) return undefined;
	// `uv run python` would allow any program
	if (prefix.length >= 3 && RUNNER_SUBCOMMANDS.has(prefix[1]) && isInterpreterName(basename(prefix[2]))) return undefined;
	return prefix;
}

/**
 * True when a prefix the user typed for "Yes, and always allow" is safe to remember:
 * not an interpreter, runner or privilege command (a remembered `bash` or
 * `find` allows anything), not a removal, and not a bare script runner
 * (`npm run` would allow every script).
 */
export function isRememberablePrefix(typed: readonly string[]): boolean {
	if (NEVER_RULE_ROOTS.has(typed[0] ?? "")) return false;
	const tokens = canonicalize(typed);
	const [root, ...args] = tokens;
	if (root === undefined || isRemoval([...tokens])) return false;
	const name = basename(root);
	if (isInterpreterName(name) || isRunnerName(name) || PRIVILEGE_COMMANDS.has(name)) return false;
	if (name === "rtk") {
		const sub = args[0];
		if (sub === undefined || sub.startsWith("-") || sub === "run") return false;
		return isRememberablePrefix(RTK_RUNNERS.has(sub) ? args.slice(1) : args);
	}
	if ((MULTI_COMMAND_TOOLS.has(name) || Object.hasOwn(COMMAND_ARITY, name)) && RUNNER_SUBCOMMANDS.has(args[0] ?? "")) {
		const script = args[1];
		return script !== undefined && !script.startsWith("-") && !isInterpreterName(basename(script));
	}
	return true;
}

/**
 * True when an exact rule the user approved is safe to remember: not a
 * removal and not a privilege command. Unlike a prefix, an exact rule names
 * one command token-for-token, so interpreters (`python3 x.py`) and script
 * runners (`npm run build`) are fine: only that command runs unasked.
 */
export function isRememberableExact(typed: readonly string[]): boolean {
	if (NEVER_RULE_ROOTS.has(typed[0] ?? "")) return false;
	const tokens = canonicalize(typed);
	const [root, ...args] = tokens;
	if (root === undefined || isRemoval([...tokens])) return false;
	const name = basename(root);
	if (PRIVILEGE_COMMANDS.has(name)) return false;
	if (name === "rtk") {
		const sub = args[0];
		if (sub === undefined || sub.startsWith("-") || sub === "run") return false;
		return isRememberableExact(RTK_RUNNERS.has(sub) ? args.slice(1) : args);
	}
	return true;
}

/**
 * True when every simple command is read-only or starts with one of the
 * remembered prefixes (token-wise, after stripping safe env/wrappers).
 * `npm test && rm x` is not covered by `npm test`, and removals are never
 * covered, even by a prefix the user typed (`git` does not cover `git rm`).
 */
export function isCoveredByPrefixes(
	command: string,
	prefixes: readonly (readonly string[])[],
	cwd: string,
	exact: readonly (readonly string[])[] = [],
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
): boolean {
	if (prefixes.length === 0 && exact.length === 0) return false;
	const trimmed = command.trim();
	if (trimmed === "" || trimmed.length > MAX_COMMAND_LENGTH) return false;
	const tokens = tokenize(maskForAnalysis(trimmed, scratch), scratch);
	if (tokens === null || tokens.length === 0) return false;
	const segments = normalizeGitSegments(tokens, cwd, gitRepos);
	const dirs = segmentDirs(tokens, cwd);
	if (
		!segments.every(
			(segment, k) =>
				isReadOnlySegment(segment, cwd, scratch, fetchHosts, gitRepos, dirs[k][0]) ||
				isCoveredSegment(segment, prefixes, cwd, exact, scratch, dirs[k], gitRepos),
		)
	)
		return false;
	// the tokenizer drops the operators: the walk knows which `cd` may not have happened before a write
	for (const { unit, dirs: places } of walkUnits(trimmed, cwd)) {
		const blocker = segmentBlocker({ argv: unit, globs: unit.map(() => false) }, cwd, scratch, false, places[0], undefined, gitRepos);
		if (blocker?.effect === "write" && places.some((dir) => writeProblem(blocker, cwd, dir ?? null, scratch) !== undefined)) return false;
	}
	return !gitRunsInOtherRepo(segments, cwd, true, gitRepos);
}

/**
 * The repo roots a "Yes, and allow git in <repo>/ this session" grant needs
 * for `command` to stop asking about its cd into another repository (the
 * CD_GIT_REASON case), one per directory git would run in. undefined when
 * there is no such run, or one can't be granted: its directory is unknown or
 * gitRepoRootOf finds no root to grant. Then no grant is offered.
 */
export function gitGrantRoots(command: string, cwd: string, scratch?: Scratch, gitRepos?: readonly string[]): string[] | undefined {
	const trimmed = command.trim();
	if (trimmed === "" || trimmed.length > MAX_COMMAND_LENGTH) return undefined;
	const segments = tokenize(maskForAnalysis(trimmed, scratch), scratch);
	if (segments === null) return undefined;
	const normalized = normalizeGitSegments(segments, cwd, gitRepos);
	if (!gitInOtherRepoAfterCd(segments, normalized, cwd, gitRepos)) return undefined;
	const roots: string[] = [];
	const dirs = segmentDirs(normalized, cwd);
	for (const [k, segment] of normalized.entries()) {
		const [root] = canonicalize(stripPrefixes(segment.argv, segment.globs, true)?.argv ?? []);
		if (root === undefined || basename(root) !== "git") continue;
		const [dir] = dirs[k];
		if (dir !== undefined && (dir === cwd || !foreignGitDir(dir, cwd, gitRepos))) continue;
		if (dir === undefined) return undefined;
		const repo = gitRepoRootOf(dir);
		if (repo === undefined) return undefined;
		if (!roots.includes(repo)) roots.push(repo);
	}
	return roots.length > 0 ? roots : undefined;
}
