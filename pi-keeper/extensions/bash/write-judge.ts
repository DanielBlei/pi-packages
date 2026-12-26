import { homedir } from "node:os";
import { basename } from "node:path";
import { SHELLS } from "../modes/command-names.ts";
import { DANGEROUS_RAW_PATTERNS, DOWNLOAD_SUBSTITUTION } from "../modes/dangerous.ts";
import { onlyHoldsDownloads } from "./held-downloads.ts";
import { WRITE_INDICATORS } from "../modes/protected-paths.ts";
import {
	MAX_COMMAND_LENGTH,
	expandHome,
	isInsideSubagentArtifactDir,
	isProtectedPath,
	isSecretFile,
	isSubagentArtifactPath,
	realpathLoose,
	resolvePath,
	scratchOf,
	type Segment,
} from "./paths.ts";
import { lexLine, lineCommands } from "./lexer.ts";
import { DOTDOT, climbsThroughLink, feedScripts, joinContinuations, looseUnits, tokenize } from "./tokenizer.ts";
import { extractStdinFeeds, maskForAnalysis, stripPrefixes } from "./prefix.ts";
import { hasRemoval, nestedScripts, runnerInner, scanUnits, type PathContext } from "./scan.ts";
import { writeBlock, type Target } from "./git-and-flags.ts";
import { namedWriteTargets } from "./option-targets.ts";
import { landingTargets, scratchForWriter } from "./write-targets.ts";
import { DIR_CHANGERS, looksLikePath, redirectPlaces, unitsWithDirs, walkUnits } from "./walk.ts";
import { HARMLESS_DEVICES, landsAt, segmentBlocker, segmentDirs, targetProblem, type TargetProblem } from "./segment.ts";
import { REMOVERS, autoWritableWord, inRunDir, isAbsent, isDangerousUnit, tempTop, xargsFed } from "./places.ts";
import { redirectTargets } from "./search.ts";

/** A redirect target the shell still expands: `bashWriteTargets` can't say which file it opens. */
const EXPANDS = /[$`*?[{]/;

/**
 * True when every command of the line is on the read-only list and each redirect names a literal, unprotected file. A
 * `>` or a word such as `rm` in its text is then data (`jq 'select(.a > 1)'`). `bashWriteTargets` does not list every
 * protected file (`~/.bashrc`), so the redirects are checked here too. An allowlist on purpose: programs nested in other commands' arguments can't be listed.
 */
export function provenRead(text: string, ctx: PathContext): boolean {
	if (/`|\$\(|[<>]\(/.test(text)) return false;
	const tokens = lexLine(text);
	if (tokens === null) return false;
	const commands = lineCommands(tokens);
	// after a `cd`, where a group's redirect lands is not tracked (`cd .git; { cd ..; } > config`)
	const moves = commands.some(({ argv }) => DIR_CHANGERS.has(argv[0] ?? ""));
	const unsure = (target: string): boolean =>
		EXPANDS.test(target) || DOTDOT.test(target) || (moves && !/^[/~]/.test(target)) || isProtectedPath(target, ctx);
	if (tokens.some((token) => "redirect" in token && unsure(token.redirect))) return false;
	return commands.every(
		({ argv }) => DIR_CHANGERS.has(argv[0] ?? "") || segmentBlocker({ argv, globs: argv.map(() => false) }, ctx.cwd) === undefined,
	);
}

/**
 * True when the command looks dangerous (ask in default and auto):
 * DANGEROUS_COMMANDS, critical-path rm, safety-off flags, download-and-run,
 * and writes that name a protected path. Accident guard only. `readsOnly`: the
 * caller proved that what the command expands to only reads.
 */
export function isDangerousCommand(command: string, ctx: PathContext, readsOnly = false): boolean {
	// heredoc/here-string text is data, except when a shell reads it or bash expands substitutions in it
	const { text, feeds } = extractStdinFeeds(command);
	if (feedScripts(feeds).some((script) => isDangerousCommand(script, ctx))) return true;
	const joined = joinContinuations(text);
	if (DANGEROUS_RAW_PATTERNS.some((pattern) => pattern.test(text) || pattern.test(joined))) return true;
	if ((DOWNLOAD_SUBSTITUTION.test(text) || DOWNLOAD_SUBSTITUTION.test(joined)) && !onlyHoldsDownloads(command)) return true;
	for (const { unit, runs } of walkUnits(command, ctx.cwd)) {
		if (!DIR_CHANGERS.has(basename(unit[0] ?? "")) && runs.some((cwd) => isDangerousUnit(unit, ctx, cwd))) return true;
	}
	return protectedWrite(command, ctx, readsOnly) !== undefined;
}

/** The protected path a command writes, or names next to something that may write it; undefined for none. */
export function protectedWrite(command: string, ctx: PathContext, readsOnly = false): string | undefined {
	// a write command naming a protected path (`mkdir .git/hooks`, `tar -C .git`)
	const [target] = bashWriteTargets(command, ctx, "protected");
	if (target !== undefined) return target;
	const { text } = extractStdinFeeds(command);
	if (!WRITE_INDICATORS.test(text) || readsOnly || provenRead(text, ctx)) return undefined;
	const words = scanUnits(command).flat().concat(looseUnits(text).flat());
	// a `..` after a link is also read as the kernel follows it (`rm link/../hooks/x`)
	const lands = (w: string): boolean =>
		DOTDOT.test(w) &&
		climbsThroughLink(expandHome(w, homedir(), ctx.cwd), ctx.cwd) &&
		isProtectedPath(landsAt(expandHome(w, homedir(), ctx.cwd), ctx.cwd), ctx);
	return words.find((w) => looksLikePath(w) && (isProtectedPath(w, ctx) || lands(w)) && !isSubagentArtifactPath(w, ctx));
}

/**
 * One write target of a shell command, judged for the artifact-dir exemption:
 * a literal word (no `$`, glob, brace, `~user`, `..`), resolving by realpath of
 * the nearest existing ancestor inside a pi-subagents artifact dir, and not a
 * secret file. Same strictness as targetProblem, which is why unresolvable
 * targets are refused rather than excused.
 */
function targetIsArtifactLiteral(target: Target, ctx: PathContext, dir: string | null | undefined): boolean {
	const word = target.word;
	if (target.remote === true || target.glob || word === "" || /[$`*?[{]/.test(word)) return false;
	if (word.startsWith("~") && !word.startsWith("~/")) return false; // ~user
	if (/(^|\/)\.\.(\/|$)/.test(word)) return false; // symlinks make `a/../b` unknowable
	const where = dir === null ? undefined : (dir ?? ctx.cwd);
	if (where === undefined && !/^[/~]/.test(word)) return false;
	const resolved = resolvePath(word, where ?? "/");
	const real = realpathLoose(resolved);
	if (!isInsideSubagentArtifactDir(resolved, ctx) || !isInsideSubagentArtifactDir(real, ctx)) return false;
	return !isSecretFile(resolved, ctx) && !isSecretFile(real, ctx);
}

/**
 * True when the segment only moves into an artifact dir (`cd <artifact dir>`):
 * it writes nothing, and the segments after it resolve their targets there.
 * Any other segment that is neither read-only nor a write is refused.
 */
function isArtifactDirChange(segment: Segment, ctx: PathContext, dir: string | null | undefined): boolean {
	if (!DIR_CHANGERS.has(basename(segment.argv[0] ?? ""))) return false;
	const operands = segment.argv.slice(1).filter((word) => !word.startsWith("-"));
	if (operands.length === 0) return false; // a bare `cd` goes home
	return operands.every((word) => targetIsArtifactLiteral({ word, glob: false }, ctx, dir));
}

/**
 * True when every write a shell command makes lands inside a pi-subagents
 * artifact dir and the command deletes nothing: the shape a child uses to
 * create its own report directory (`mkdir -p .../outputs/<id> && echo ok`,
 * `touch .../outputs/<id>/context.md`). Read-only commands and a `cd` into the
 * artifact dir mixed in are fine; one target that can't be checked, one
 * deletion, or nothing written at all makes it false, so the mode's ask stays.
 */
export function bashWritesInsideArtifactDirs(command: string, ctx: PathContext): boolean {
	const trimmed = command.trim();
	if (trimmed === "" || trimmed.length > MAX_COMMAND_LENGTH) return false;
	if (hasRemoval(trimmed)) return false;
	const tokens = tokenize(maskForAnalysis(trimmed, scratchOf(ctx)), scratchOf(ctx));
	if (tokens === null) return false;
	const dirs = segmentDirs(tokens, ctx.cwd);
	let wrote = false;
	for (const [k, segment] of tokens.entries()) {
		if (REMOVERS.has(basename(segment.argv[0] ?? ""))) return false;
		const blocker = segmentBlocker(segment, ctx.cwd, scratchOf(ctx));
		if (blocker === undefined) continue; // read-only: nothing to judge
		if (blocker.effect === "write") {
			if (!Array.isArray(blocker.targets) || blocker.targets.length === 0) return false;
			for (const target of blocker.targets) {
				if (HARMLESS_DEVICES.has(target.word)) continue;
				if (!targetIsArtifactLiteral(target, ctx, dirs[k][0] ?? null)) return false;
				wrote = true;
			}
			continue;
		}
		// neither read-only nor a write: only a `cd` into an artifact dir passes
		if (!isArtifactDirChange(segment, ctx, dirs[k][0] ?? null)) return false;
	}
	return wrote;
}

/**
 * Literal write targets outside the cwd and the scratch dir that a shell
 * command names (write-effect commands and FILE_WRITERS: `cp x ~/foo`,
 * `sed -i s/a/b/ /etc/hosts`). Unresolvable targets (`$OUT`, globs) are not
 * listed: auto mode is an accident guard and stays permissive for them.
 */
export function outsideCwdBashWrites(command: string, ctx: PathContext): string[] {
	return bashWriteTargets(command, ctx, "outside");
}

/** Words that open or continue a compound command: the command they introduce follows them. */
const COMPOUND_LEADERS = new Set(["{", "}", "!", "if", "then", "elif", "else", "while", "until", "do", "time"]);

function withoutLeaders(segment: Segment): Segment {
	let k = 0;
	while (k < segment.argv.length - 1 && COMPOUND_LEADERS.has(segment.argv[k] ?? "")) k++;
	return k === 0 ? segment : { argv: segment.argv.slice(k), globs: segment.globs.slice(k) };
}

/** `$(pwd)` and `$(echo <word>)` written out, so that a word or redirect target holding one can be read. */
function foldSubstitutions(command: string): string {
	return command.replace(
		/\$\(\s*(?:(pwd(?: -[LP])?)|echo\s+([A-Za-z0-9_./~+@:,=][A-Za-z0-9_./~+@:,=-]*))\s*\)|`\s*(?:(pwd)|echo\s+([A-Za-z0-9_./~+@:,=][A-Za-z0-9_./~+@:,=-]*))\s*`/g,
		(_all, pwd?: string, word?: string, tickPwd?: string, tickWord?: string) =>
			(pwd ?? tickPwd) !== undefined ? "$PWD" : (word ?? tickWord ?? ""),
	);
}

/**
 * Literal targets of write commands and redirects with the given problem (outside the project, or a protected
 * path). Two readings, each only adding: the line as a flat sequence of commands (substitutions and nested shells
 * judged from the session cwd), and once through walkUnits, which already holds every nested command with the
 * directories it may run in.
 */
function bashWriteTargets(command: string, ctx: PathContext, want: TargetProblem, resolved?: string[]): string[] {
	if (command.trim() === "" || command.trim().length > MAX_COMMAND_LENGTH) return [];
	const trimmed = withoutInputTargets(command.trim());
	const found = flatWriteTargets(trimmed, ctx, want, 0, resolved);
	const line = foldSubstitutions(maskForAnalysis(trimmed, scratchOf(ctx)));
	// the protected-path scan of the whole line reads redirect targets from the cwd only, and as text
	if (want === "outside" || want === "protected") found.push(...redirectTargets(line, ctx, want, pairable(trimmed)));
	const judged = new Set<string>();
	for (const { unit, dirs } of walkUnits(line, ctx.cwd)) {
		for (const dir of dirs) {
			const key = JSON.stringify([unit, dir ?? null]);
			if (judged.has(key)) continue;
			judged.add(key);
			// the walk drops quoting, so a word that could expand counts as unchecked (the flat pass judged the quoted ones)
			judgeWrite(
				{ argv: unit, globs: unit.map((word) => /[$*?[{]/.test(word.replace(/^\$PWD(?=\/|$)/, ""))) },
				dir ?? null,
				ctx,
				want,
				found,
				resolved,
			);
		}
	}
	return [...new Set(found)];
}

/** A line judged redirect by redirect (redirectPlaces): one that substitutes or feeds stdin is judged as a whole, before and after it is rewritten. */
function pairable(command: string): boolean {
	return !/\$\(|`|<</.test(command);
}

/**
 * The line without its input redirections (`< file`, `0<file`): what they name is read, never written. Quoted text
 * (a nested script too) stays, and so does a line with a heredoc, `$'…'`, or a substitution inside quotes.
 */
function withoutInputTargets(command: string): string {
	if (!command.includes("<") || command.includes("<<") || command.includes("$'")) return command;
	let out = "";
	let i = 0;
	while (i < command.length) {
		const ch = command[i] ?? "";
		let end = i + 1;
		if (ch === "\\") end = i + 2;
		else if (ch === "'" || ch === '"') {
			end = i + 1;
			while (end < command.length && command[end] !== ch) end += ch === '"' && command[end] === "\\" ? 2 : 1;
			end++;
			if (ch === '"' && /\$\(|`/.test(command.slice(i, end))) return command;
		} else if (ch === "#" && /(^|[\s;&|()])$/.test(out)) {
			const newline = command.indexOf("\n", i);
			end = newline === -1 ? command.length : newline;
		} else if (ch === "<" && !/^[<(>&]/.test(command.slice(i + 1))) {
			const target = /^<[ \t]*(?:'[^']*'|"[^"$`\\]*"|[^\s;&|<>()'"`\\]+)(?=$|[\s;&|<>)])/.exec(command.slice(i));
			if (target !== null) {
				out = `${out.replace(/(^|[\s;&|()])\d+$/, "$1")} `;
				i += target[0].length;
				continue;
			}
		}
		out += command.slice(i, end);
		i = end;
	}
	return out;
}

/** A directory nobody knows (`cd "$X"`, `cd -`, `cd "$X/.."`): a protected name there is also judged as the plain spelling (PROT-1). */
function unknownProtected(want: TargetProblem, dir: string | null | undefined): boolean {
	return want === "protected" && (dir === null || dir?.startsWith("/~") === true);
}

/** Adds the targets of one simple command run in `dir` that have the problem `want`. */
function judgeWrite(
	segment: Segment,
	dir: string | null | undefined,
	ctx: PathContext,
	want: TargetProblem,
	found: string[],
	resolved?: string[],
): void {
	// an undefined `dir` is the session cwd
	if (unknownProtected(want, dir)) judgeWrite(segment, undefined, ctx, want, found, resolved);
	let blocker = segmentBlocker(segment, ctx.cwd, scratchOf(ctx));
	if (blocker !== undefined && blocker.effect !== "write") {
		// `git -c x=y init ~/d` is refused for its flag; it still writes the path it names
		const stripped = stripPrefixes(segment.argv, segment.globs, true);
		const [root, ...args] = stripped?.argv ?? [];
		const named = root === undefined ? undefined : namedWriteTargets(basename(root), args, (stripped?.globs ?? []).slice(1));
		if (named !== undefined) blocker = writeBlock("writes", basename(root ?? ""), named);
	}
	if (blocker?.effect !== "write" || !Array.isArray(blocker.targets)) return;
	const scratch = scratchOf(ctx);
	const landed = landingTargets(blocker, ctx.cwd, dir, scratch);
	if (want === "outside" && landed.throughLinks !== undefined) found.push(landed.throughLinks.path);
	for (const target of [...blocker.targets, ...landed.extra]) {
		if (targetProblem(target, ctx.cwd, dir, scratchForWriter(blocker.label, scratch)) !== want) continue;
		if (
			want === "protected" ||
			!(inRunDir(target.word, ctx, dir, true) || (blocker.label !== "ln" && autoWritableWord(target.word, ctx, dir)))
		) {
			found.push(target.word);
			if (dir !== null && !/[$`*?[{]/.test(target.word)) resolved?.push(resolvePath(target.word, dir ?? ctx.cwd));
		}
	}
}

/** The flat reading of bashWriteTargets, including `$(…)`, `sh -c`, `eval` and compound bodies. */
function flatWriteTargets(command: string, ctx: PathContext, want: TargetProblem, depth: number, resolved?: string[]): string[] {
	const trimmed = command.trim();
	if (trimmed === "" || trimmed.length > MAX_COMMAND_LENGTH || depth > 4) return [];
	const { text, inner } = unsubstituted(maskForAnalysis(trimmed, scratchOf(ctx)));
	// a substitution runs its own commands: judged like a line of their own
	const found: string[] = inner.flatMap((script) => flatWriteTargets(script, ctx, want, depth + 1, resolved));
	if (want === "outside" || want === "protected") found.push(...redirectTargets(text, ctx, want, pairable(trimmed)));
	const parsed = tokenize(text, scratchOf(ctx));
	// a line the tokenizer refuses (functions, `case`, subshells) is read loosely
	const tokens = (parsed ?? scanUnits(text).map((argv) => ({ argv, globs: argv.map(() => false) }))).map(withoutLeaders);
	const dirs = segmentDirs(tokens, ctx.cwd);
	// a command a launcher runs (`env cp a /etc/x`, `ionice cp a /etc/x`) is judged the same way
	const judge = (segment: Segment, dir: string | null | undefined, level: number): void => {
		judgeWrite(segment, dir, ctx, want, found, resolved);
		const [root = "", ...args] = segment.argv;
		if (parsed !== null && (SHELLS.has(basename(root)) || root === "eval")) {
			for (const script of nestedScripts([root, ...args])) found.push(...flatWriteTargets(script, ctx, want, depth + 1, resolved));
		}
		if (level < 4) for (const argv of runnerInner(segment.argv)) judge({ argv, globs: argv.map(() => false) }, dir, level + 1);
	};
	for (const [k, segment] of tokens.entries()) judge(segment, dirs[k]?.[0] ?? null, 0);
	for (const { words, dir } of xargsFed(trimmed, ctx, (name) => name === "touch" || name === "tee" || name === "mkdir")) {
		const places = unknownProtected(want, dir ?? null) ? [null, undefined] : [dir ?? null];
		for (const word of words ?? [])
			if (places.some((at) => targetProblem({ word, glob: false }, ctx.cwd, at, scratchOf(ctx)) === want)) found.push(word);
	}
	return [...new Set(found)];
}

/**
 * The line with each `$(…)` and backquoted substitution replaced by the word `X`, and each here-string or
 * heredoc operator dropped, so the writes around them can be read. The substitutions' own text is returned.
 */
function unsubstituted(command: string): { text: string; inner: string[] } {
	const inner: string[] = [];
	let text = command;
	for (let pass = 0; pass < 8; pass++) {
		const next = text.replace(/\$\(\([^]*?\)\)|\$\(([^()]*)\)|`([^`]*)`/g, (_m, a: string | undefined, b: string | undefined) => {
			if (a !== undefined || b !== undefined) inner.push(a ?? b ?? "");
			return "X";
		});
		if (next === text) break;
		text = next;
	}
	text = text.replace(/<<<\s*("[^"]*"|'[^']*'|\S+)/g, " ").replace(/<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/g, " ");
	return { text, inner };
}

/** The temp entries a command or a written path would create: remembered once the call is allowed. */
export function newTempEntries(command: string | undefined, path: string | undefined, ctx: PathContext): string[] {
	const strict: PathContext = { ...ctx, tempEntries: undefined };
	const targets: string[] = [];
	if (command !== undefined) {
		bashWriteTargets(command, strict, "outside", targets);
		// redirect targets: each from the directories it opens in
		for (const { target, dirs: opened } of redirectPlaces(command, ctx.cwd) ?? [])
			for (const dir of opened) targets.push(resolvePath(target, dir ?? ctx.cwd));
		// where that can't be told, a relative one is read from the one directory the command's units run in
		const dirs = [...new Set(unitsWithDirs(command, ctx).map((unit) => unit.dir))];
		const from = dirs.length === 1 ? dirs[0] : undefined;
		for (const word of redirectTargets(command, strict, "outside")) {
			if (/^[/~]/.test(word)) targets.push(resolvePath(word, ctx.cwd));
			else if (from !== undefined) targets.push(resolvePath(word, from));
		}
	} else if (path !== undefined) targets.push(resolvePath(path, ctx.cwd));
	const names = targets.flatMap((target) => {
		const top = /[$`*?[{]/.test(target) ? undefined : tempTop(target, ctx);
		return top !== undefined && isAbsent(top.dir) ? [top.name] : [];
	});
	return [...new Set(names)];
}
