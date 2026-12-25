/** The directory each unit of a command runs in. */

import { gitGlobals } from "./git-globals.ts";
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";
import { RTK_RUNNERS, SHELLS } from "../modes/command-names.ts";
import { SECRET_HOME_PATHS } from "../modes/protected-paths.ts";
import {
	MAX_COMMAND_LENGTH,
	expandHome,
	isInProject,
	isInside,
	isInsideScratch,
	isSecretFile,
	isStrictlyInsideScratch,
	realpathLoose,
	resolvePath,
	type Scratch,
	type SecretContext,
} from "./paths.ts";
import { DOTDOT, climbsThroughLink, feedScripts, joinContinuations, looseUnits, substitutionScripts, tokenize } from "./tokenizer.ts";
import { ASSIGNMENT, extractStdinFeeds, shellScript, stripPrefixes } from "./prefix.ts";
import { rtkInnerUnits, runnerInner, scanUnits, shellWord, type PathContext } from "./scan.ts";
import { FIND_EXEC, findRoots, lexLine } from "./lexer.ts";
import { expandOldTar } from "./option-targets.ts";
import { inGrantedRepo, projectFiles } from "./git-repos.ts";

/** A directory a command may run in; undefined when it can't be known. */
export type Dir = string | undefined;

/** Commands that change the shell's directory for the rest of the command. */
export const DIR_CHANGERS = new Set(["cd", "pushd", "popd"]);

/** A directory deeper than this is not followed: repeated `cd`s that all fail would make every later check slower. */
const MAX_DIR_DEPTH = 40;

/** Where `cd "$X/.."` lands: nobody knows, and it climbs, so it is judged as outside every project. */
const ELSEWHERE = "/~unknown";

/** `value` as a directory seen from `dir`: undefined for an expansion, a glob, or a relative path from an unknown place. */
function dirFrom(value: string | undefined, dir: Dir): Dir {
	if (value === undefined) return undefined;
	const expanded = expandHome(value, homedir(), dir);
	if (/[$`]/.test(expanded) && DOTDOT.test(expanded)) return ELSEWHERE;
	if (/[$*?[{`]/.test(expanded) || (dir === undefined && !expanded.startsWith("/"))) return undefined;
	const resolved = resolve(dir ?? "/", expanded);
	return resolved.split(sep).length > MAX_DIR_DEPTH ? undefined : resolved;
}

/** Directory after `cd`/`pushd`/`popd`; undefined when it can't be known. */
function changedDir(root: string, args: string[], cwd: Dir): Dir {
	if (root === "popd") return undefined;
	const operands = args.filter((a) => !a.startsWith("-") || a === "-");
	const target = operands[0] ?? (root === "cd" ? "~" : undefined);
	// `cd -`, `pushd +1`, bare `pushd` (swap)
	if (target === undefined || target === "-" || target.startsWith("+")) return undefined;
	return dirFrom(target, cwd);
}

/** How many directories a command may be in after `cd`s that can fail. */
const MAX_POSSIBLE_DIRS = 8;

/**
 * The directories later commands may run in after `cd`/`pushd`/`popd`. A target
 * that is not a directory now may make the `cd` fail (`cd nope || rm -rf a`,
 * `cd nope; rm -rf a`), so the directories before it stay possible too.
 * undefined is a directory that can't be known.
 */
function possibleDirs(
	root: string,
	args: string[],
	dirs: ReadonlyArray<string | undefined>,
	state: Pick<DirState, "made" | "gone">,
	chained: boolean,
): Array<string | undefined> {
	const next = new Set<string | undefined>();
	for (const dir of dirs) {
		const changed = changedDir(root, args, dir);
		next.add(changed);
		if (changed !== undefined && !(chained ? state.made.has(changed) || canEnter(changed) : isThere(changed, state))) next.add(dir);
	}
	return capDirs([...next]);
}

/** At most MAX_POSSIBLE_DIRS different directories. The last one is where the command line started: after any number of failed `cd`s the shell is still there. */
function capDirs(dirs: readonly Dir[]): Dir[] {
	const all = [...new Set(dirs)];
	return all.length > MAX_POSSIBLE_DIRS ? [...all.slice(0, MAX_POSSIBLE_DIRS - 1), all[all.length - 1]] : all;
}

/** True when `cd` into `path` would succeed. */
export function canEnter(path: string): boolean {
	try {
		accessSync(path, fsConstants.X_OK);
		return isDirectory(path);
	} catch {
		return false;
	}
}

/** True when `path` is a directory at this point of the line: made by it, or there now and not removed by it. */
function isThere(path: string, { made, gone }: Pick<DirState, "made" | "gone">): boolean {
	return made.has(path) || (!isGone(path, gone) && canEnter(path));
}

/** `gone` holds paths, and `<dir>/` for all that is in a directory. */
function isGone(path: string, gone: ReadonlySet<string>): boolean {
	return [...gone].some((entry) => path === entry || path.startsWith(entry.endsWith("/") ? entry : `${entry}/`));
}

/** True when `mkdir` surely makes `path`: nothing else has its name, and the directory it goes into is there and writable. */
function canMake(path: string, parents: boolean, state: DirState): boolean {
	if (isThere(path, state)) return true;
	const free = (at: string): boolean => isGone(at, state.gone) || !existsSync(at);
	if (!free(path)) return false;
	let up = dirname(path);
	while (parents && !state.made.has(up) && free(up)) up = dirname(up);
	if (state.made.has(up)) return true;
	try {
		accessSync(up, fsConstants.W_OK);
		return isThere(up, state);
	} catch {
		return false;
	}
}

const REMOVERS = new Set(["rm", "rmdir", "mv", "unlink"]);

/**
 * Records what a `mkdir` surely creates, so a later `cd` into it counts as working, and what may have been removed, so
 * it does not. `chained`: all that follows runs only if this worked.
 */
function noteFolders(unit: readonly string[], state: DirState, sure: boolean, chained: boolean): void {
	const root = basename(unit[0] ?? "");
	const args = unit.slice(1);
	const known = (word: string): string[] => state.dirs.flatMap((dir) => (dir === undefined ? [] : [resolvePath(word, dir)]));
	if (root === "mkdir" && sure) {
		const options = args.filter((word) => word.startsWith("-"));
		if (!chained && options.some((word) => !/^(?:-[pv]*m?|-m\d+|--parents|--verbose|--mode=.*)$/.test(word))) return;
		const parents = options.some((word) => /^(?:-[a-z]*p[a-z]*|--parents)$/.test(word));
		for (const word of args) {
			if (word.startsWith("-") || /[$*?[{`]/.test(word)) continue;
			for (const path of known(word)) if (chained || canMake(path, parents, state)) state.made.add(path);
		}
	} else if (REMOVERS.has(root)) {
		for (const word of args) {
			if (word.startsWith("-")) continue;
			const glob = word.search(/[*?[{]/);
			const paths = glob === -1 ? known(word) : known(word.slice(0, word.lastIndexOf("/", glob) + 1) || ".").map((dir) => `${dir}/`);
			for (const path of paths) {
				state.gone.add(path);
				for (const made of state.made) if (isGone(made, new Set([path]))) state.made.delete(made);
			}
		}
	}
}

export function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** The output redirect targets of one command, and where the shell is when it opens them. */
interface Opened {
	targets: string[];
	shell: Dir[];
}

/** Where the shell may be at one point of a line (the first is where it is when every `cd` worked), and what the line made and removed before it. */
export interface DirState {
	dirs: Dir[];
	made: Set<string>;
	gone: Set<string>;
	/** Collects each command's redirects, when redirectPlaces asks for them. */
	opened?: Opened[];
}

/**
 * Applies one command to the state: `cd`/`pushd`/`popd` move it, `mkdir` makes a later `cd` work. Only a plain,
 * unconditional `cd` replaces the directory; any other one may not move this shell, so it only adds one. `sure`: it
 * surely runs, in this shell or a child. `chained`: all that follows runs only if it worked.
 */
export function stepDirs(unit: readonly string[], state: DirState, plain = true, sure = plain, chained = false): void {
	const root = basename(unit[0] ?? "");
	if (!DIR_CHANGERS.has(root)) return noteFolders(unit, state, sure, chained);
	const next = possibleDirs(root, unit.slice(1), state.dirs, state, chained);
	state.dirs = plain ? next : capDirs([...next, ...state.dirs]);
}

/** The state at the start of a line. */
export function startIn(cwd: Dir): DirState {
	return { dirs: [cwd], made: new Set(), gone: new Set() };
}

/** The state of commands that may not run here: what they make is not known to be there, what they remove may be gone. */
function maybe(state: DirState, dirs = state.dirs): DirState {
	return { ...state, dirs, made: new Set(state.made) };
}

/** Runners whose flag moves the directory they work in: `git -C d`, `make -C d`, `tar -C d`, `npm --prefix d`. */
const DIR_FLAGS: Record<string, readonly string[]> = {
	make: ["-C", "--directory"],
	env: ["-C", "--chdir"],
	tar: ["-C", "--directory"],
	npm: ["-C", "--prefix"],
	pnpm: ["-C", "--dir"],
	yarn: ["--cwd"],
	bun: ["--cwd"],
	go: ["-C"],
	cargo: ["-C"],
	uv: ["--directory"],
	poetry: ["-C", "--directory"],
	terraform: ["-chdir"],
	tofu: ["-chdir"],
	gradle: ["-p", "--project-dir"],
	gradlew: ["-p", "--project-dir"],
	mvn: ["-f", "--file"],
	mvnw: ["-f", "--file"],
};

/** Tools whose short `-C` may be attached to its value or clustered (`-xzC dir`). */
const CLUSTERED_C = new Set(["make", "env", "tar", "pnpm"]);

/** cargo's global options that take the next word. */
const CARGO_VALUE_FLAGS = new Set(["--config", "-Z", "--color"]);

/** True when `word` ends the words the tool reads itself: what follows belongs to its subcommand or to a program. */
function endsOwnOptions(name: string, word: string, seen: readonly string[]): boolean {
	if (word.startsWith("-") || word.startsWith("+")) return false;
	if (name === "env") return !ASSIGNMENT.test(word);
	if (name === "cargo" || name === "terraform" || name === "tofu") return true;
	// `uv run cmd --directory d`: the flag is cmd's
	if (name === "uv" || name === "poetry" || name === "bun") return seen.includes("run") || (name === "bun" && word.includes("."));
	return false;
}

/** The directories a command's own flags name, in the order they apply. */
function chdirValues(name: string, args: readonly string[]): Array<string | undefined> {
	if (name === "git") return gitGlobals(args).options.flatMap(({ flag, value }) => (flag === "-C" ? [value] : []));
	const flags = Object.hasOwn(DIR_FLAGS, name) ? DIR_FLAGS[name] : undefined;
	if (flags === undefined) return [];
	// go takes `-C` only as its first flag, before or right after the subcommand words
	if (name === "go") {
		const at = args.findIndex((a) => a.startsWith("-"));
		if (at === -1 || at > 2 || !args.slice(0, at).every((a) => /^[a-z]+$/.test(a))) return [];
		const flag = args[at] ?? "";
		return flag === "-C" ? [args[at + 1]] : flag.startsWith("-C=") ? [flag.slice(3)] : [];
	}
	const values: Array<string | undefined> = [];
	const seen: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const word = args[i] ?? "";
		if (word === "--" || endsOwnOptions(name, word, seen)) break;
		seen.push(word);
		const flag = flags.find((f) => word === f || (f.length > 2 && word.startsWith(`${f}=`)));
		if (flag !== undefined) values.push(word === flag ? args[++i] : word.slice(flag.length + 1));
		else if ((name === "env" && (word === "-u" || word === "--unset")) || (name === "cargo" && CARGO_VALUE_FLAGS.has(word))) i++;
		else if (CLUSTERED_C.has(name) && /^-[A-Za-z]*C/.test(word)) {
			// `-C<dir>` and a cluster (`-xzC dir`)
			const rest = word.slice(word.indexOf("C") + 1);
			values.push(rest !== "" ? rest : args[++i]);
		} else if ((name === "cargo" || name === "poetry") && word.startsWith("-C")) values.push(word.slice(2));
	}
	// `mvn -f` names the project file or its directory
	if (name === "mvn" || name === "mvnw") return values.map((value) => (value?.endsWith(".xml") === true ? dirname(value) : value));
	return values;
}

/** `dirs` moved by each `-C`-style value in turn. */
function movedBy(dirs: readonly Dir[], values: ReadonlyArray<string | undefined>): Dir[] {
	return [...new Set(values.reduce<readonly Dir[]>((from, value) => from.map((dir) => dirFrom(value, dir)), dirs))];
}

/** The command itself: `rtk make -C d` and `rtk test cargo …` have the flags of the command rtk runs. */
function pastRtk(unit: readonly string[]): readonly string[] {
	let from = 0;
	while (basename(unit[from] ?? "") === "rtk") {
		let at = from + 1;
		while (unit[at]?.startsWith("-") === true) at++;
		from = unit[at] === "proxy" || RTK_RUNNERS.has(unit[at] ?? "") ? at + 1 : at;
	}
	return from > 0 ? unit.slice(from) : unit;
}

/** A repository or work tree named apart from where the command runs. */
const REPO_FLAGS = new Set(["--git-dir", "--work-tree"]);
const REPO_VARIABLE = /^GIT_(?:DIR|WORK_TREE)=(.+)$/;

/** Where the repository and work tree are that a git command names by flag or variable; a `.git` stands for its parent. */
function namedRepos(unit: readonly string[], prefix: readonly string[], runs: readonly Dir[]): Dir[] {
	const [root = "", ...args] = pastRtk(unit);
	if (basename(root) !== "git") return [];
	const values = [
		...prefix.flatMap((word) => REPO_VARIABLE.exec(word)?.[1] ?? []),
		...gitGlobals(args).options.flatMap(({ flag, value }) => (REPO_FLAGS.has(flag) && value !== undefined ? [value] : [])),
	];
	return values.flatMap((value) =>
		runs.map((dir) => {
			const at = dirFrom(value, dir);
			return at !== undefined && basename(at) === ".git" ? dirname(at) : at;
		}),
	);
}

/** The command without `--git-dir` and `--work-tree`: what it does, wherever the repository is. */
export function withoutRepoFlags(unit: readonly string[]): string[] {
	const git = unit.findIndex((word) => basename(word) === "git");
	if (git === -1) return [...unit];
	const end = git + 1 + gitGlobals(unit.slice(git + 1)).at;
	const out = unit.slice(0, git + 1);
	for (let i = git + 1; i < end; i++) {
		const word = unit[i] as string;
		if (REPO_FLAGS.has(word)) i++;
		else if (!REPO_FLAGS.has(word.split("=")[0] as string)) out.push(word);
	}
	return [...out, ...unit.slice(end)];
}

/** Where a command works: where it starts, moved by its own directory flags. */
function runsIn(command: readonly string[], dirs: readonly Dir[]): Dir[] {
	const unit = pastRtk(command);
	const name = basename(unit[0] ?? "");
	// old-style tar flags (`tar czfC out.tgz dir .`) are expanded first
	const args =
		name === "tar"
			? (expandOldTar(
					unit.slice(1),
					unit.slice(1).map(() => false),
				)?.args ?? unit.slice(1))
			: unit.slice(1);
	return movedBy(dirs, chdirValues(name, args));
}

/** One simple command of a line (prefix-stripped, as scanUnits gives them) and where it may run. */
interface WalkedUnit {
	unit: string[];
	/** Where the shell is when it starts: the directories its redirects open in. */
	shell: Dir[];
	/** Where the command starts: `shell`, moved by an `env -C` in front of it. Its relative words are read here. */
	dirs: Dir[];
	/** Where it works: `dirs`, moved by its own `-C`. */
	runs: Dir[];
	/** The repository and work tree git is told to use besides. */
	repos: Dir[];
}

/** A command's text, an operator between commands, or the commands of a subshell or substitution (a `cd` in there stays there). */
type Step = string | { op: string } | Step[];

/** What a substitution leaves in the word that held it: a value nobody knows. */
const SUBSTITUTED = "$__sub";

const SCOPE_DEPTH = 8;

/** Words that may stand before `case` or `esac` in one command. */
const CASE_WORD = /^\s*(?:(?:do|then|else|elif|time|!|\{)\s+)*(case|esac)(?:\s|$)/;

/** What a substitution puts in its word: `$(pwd)` is `$PWD`, `$(echo /etc)` its word, anything else unknown. */
function substituted(body: string): string {
	const text = body.trim();
	if (/^pwd( -[LP])?$/.test(text)) return "$PWD";
	const echoed = /^echo\s+(?:"([^"$`\\\s]*)"|'([^'\s]*)'|([A-Za-z0-9_./~+@:,=-]+))$/.exec(text);
	const value = echoed?.[1] ?? echoed?.[2] ?? echoed?.[3];
	return value === undefined || value === "" || /^-|["']/.test(value) ? SUBSTITUTED : value;
}

/**
 * The commands of a line in the order they run, with the operators between them and each subshell, substitution
 * and process substitution as a nested list. Heredocs and here-strings must be removed first.
 */
function scopeSteps(text: string): Step[] {
	let i = 0;
	/** `literal`: inside arithmetic, `[[ … ]]` or an extended glob, where `#` starts no comment. */
	const read = (close: ")" | "`" | undefined, depth: number, literal: boolean): Step[] => {
		const steps: Step[] = [];
		let command = "";
		let quoted = false;
		let cases = 0;
		let braces = 0;
		let test = false;
		const end = (): void => {
			const word = CASE_WORD.exec(command)?.[1];
			if (word !== undefined) cases = Math.max(0, cases + (word === "case" ? 1 : -1));
			if (command.trim() !== "") steps.push(command);
			command = "";
		};
		const nested = (closer: ")" | "`", plain: boolean): string => {
			const start = i;
			steps.push(read(closer, depth + 1, plain));
			return substituted(text.slice(start, i - 1));
		};
		while (i < text.length) {
			const ch = text[i] ?? "";
			const next = text[i + 1] ?? "";
			const before = text[i - 1] ?? "";
			if (ch === "\\") {
				command += ch + next;
				i += 2;
				continue;
			}
			if (ch === "`") {
				i++;
				if (close === "`") break;
				if (depth < SCOPE_DEPTH) command += nested("`", literal);
				continue;
			}
			if (next === "(" && (ch === "$" || (!quoted && (ch === "<" || ch === ">"))) && depth < SCOPE_DEPTH) {
				i += 2;
				command += nested(")", literal || text[i] === "(");
				continue;
			}
			i++;
			if (quoted) {
				if (ch === '"') quoted = false;
				command += ch;
			} else if (ch === '"') {
				quoted = true;
				command += ch;
			} else if (ch === "'") {
				const stop = text.indexOf("'", i);
				command += text.slice(i - 1, stop === -1 ? text.length : stop + 1);
				i = stop === -1 ? text.length : stop + 1;
			} else if (ch === "$" && next === "{") {
				braces++;
				command += "${";
				i++;
			} else if (ch === "}" && braces > 0) {
				braces--;
				command += ch;
			} else if (ch === "#" && !literal && !test && braces === 0 && /^[\s;&]?$/.test(before)) {
				while (i < text.length && text[i] !== "\n") i++;
			} else if (ch === "(" && depth < SCOPE_DEPTH) {
				const plain = literal || test || next === "(" || before === "(" || "@+?*!".includes(before || " ");
				end();
				steps.push(read(")", depth + 1, plain));
			} else if (ch === ")") {
				// a `case` pattern ends here; only outside a `case` does it close this scope
				const pattern = cases > 0 || CASE_WORD.exec(command)?.[1] === "case";
				end();
				if (close === ")" && !pattern) break;
			} else if ((ch === "{" || ch === "}") && /^[\s;&|()]?$/.test(before) && /^[\s;&|()]?$/.test(next)) {
				end(); // a group or a function body
			} else if (
				ch === ";" ||
				ch === "\n" ||
				(ch === "|" && before !== ">") ||
				(ch === "&" && !"<>".includes(before || " ") && next !== ">")
			) {
				end();
				const double = (ch === "&" || ch === "|") && next === ch;
				if (double || (ch === "|" && next === "&")) i++;
				steps.push({ op: double ? ch + ch : ch });
			} else {
				if (ch === "[" && next === "[") test = true;
				else if (ch === "]" && before === "]") test = false;
				command += ch;
			}
		}
		end();
		return steps;
	};
	return read(undefined, 0, false);
}

/**
 * Every simple command of `command` (also inside `sh -c`, `eval`, runners, subshells and substitutions) with the
 * directories it may run in: the session cwd, moved by earlier `cd`/`pushd`/`popd` of the same shell. A unit the
 * flat split of scanUnits finds and this walk does not is added at the session cwd: reading the line's structure
 * must never hide a command from a check.
 */
export function walkUnits(command: string, cwd: Dir): WalkedUnit[] {
	const out: WalkedUnit[] = [];
	walkScript(command, startIn(cwd), 0, out, true);
	const seen = new Set(out.map((walked) => JSON.stringify(walked.unit)));
	for (const unit of scanUnits(command)) {
		if (!seen.has(JSON.stringify(unit))) out.push(flatUnit(unit, cwd));
	}
	return out;
}

/** A unit judged as one of the session cwd, whatever the line around it does. */
export function flatUnit(unit: string[], cwd: Dir): WalkedUnit {
	return { unit, shell: [cwd], dirs: [cwd], runs: runsIn(unit, [cwd]), repos: [] };
}

/**
 * The words of one command whose substitutions were taken out. A `$(` or backtick still in it is quoted text
 * (`sh -c 'cd $(pwd)'`), which tokenize refuses: it is hidden while the words are split, then put back.
 */
function stepWords(step: string): string[][] {
	const hidden = step.replace(
		/(\\*)(\$\(|`)/g,
		(_, slashes: string, open: string) => slashes + (slashes.length % 2 === 1 ? open : open === "`" ? "\u0003" : "\u0002("),
	);
	const segments = tokenize(hidden);
	if (segments === null) return looseUnits(step);
	return segments.map((segment) => segment.argv.map((word) => word.replace(/\u0002/g, "$").replace(/\u0003/g, "`")));
}

/** A line with a function, or a `{ … }` group sent to a pipe or the background: no `cd` in it is plain. */
const UNPLAIN_LINE = /\(\s*\)\s*[{(]|(^|[\s;&|])function\s|\}\s*(\|(?!\|)|&(?!&))/;

/** `certain` is false inside anything that may not run in this shell: no `cd` there is plain. */
function walkScript(command: string, state: DirState, depth: number, out: WalkedUnit[], certain: boolean): void {
	const short = command.length <= MAX_COMMAND_LENGTH;
	const from = out.length;
	const start = state.dirs;
	// heredoc/here-string text is data, except when a shell reads it or bash expands substitutions in it
	const { text, feeds } = short && tokenize(command) !== null ? { text: command, feeds: [] } : extractStdinFeeds(command);
	if (short) walkSteps(scopeSteps(joinContinuations(text)), state, depth, out, certain && !UNPLAIN_LINE.test(text), 0);
	else for (const argv of looseUnits(text)) walkArgv(argv, state, depth, out, false);
	if (depth >= 4 || feeds.length === 0) return;
	// where in the line a feed is read is not tracked: it may run in any directory the line was in
	const seen = capDirs([...start, ...out.slice(from).flatMap((walked) => walked.shell), ...state.dirs]);
	for (const script of feedScripts(feeds)) walkScript(script, maybe(state, seen), depth + 1, out, certain);
}

/** True when every command after `from` is joined by `&&`. */
function oneChain(steps: readonly Step[], from: number): boolean {
	let broken = false;
	let op: string | undefined;
	for (const step of steps.slice(from)) {
		if (typeof step === "string") {
			broken ||= op !== undefined && op !== "&&";
			op = undefined;
		} else if (Array.isArray(step)) broken ||= op !== undefined && op !== "&&";
		else op = op === undefined || step.op !== "\n" ? step.op : op;
	}
	return !broken;
}

/** `compound`: how deep the walk is in `if`/`for`/`case` bodies, which may not run, or run again. */
function walkSteps(steps: readonly Step[], state: DirState, depth: number, out: WalkedUnit[], certain: boolean, compound: number): void {
	let before = ";";
	for (const [k, step] of steps.entries()) {
		if (Array.isArray(step)) {
			walkSteps(step, maybe(state), depth, out, certain, compound);
			continue;
		}
		if (typeof step !== "string") {
			// a newline after an operator continues it (`a &&\n b`)
			if (step.op !== "\n" || typeof steps[k - 1] !== "object" || Array.isArray(steps[k - 1])) before = step.op;
			continue;
		}
		const first = /^\s*(?:(?:do|then|else|time|!)\s+)*([a-z]+)(?:\s|$)/.exec(step)?.[1] ?? "";
		if (["if", "while", "until", "for", "case", "select"].includes(first)) compound++;
		else if (["fi", "done", "esac"].includes(first)) compound = Math.max(0, compound - 1);
		let after: string | undefined;
		for (let j = k + 1; j < steps.length && after === undefined; j++) {
			const later = steps[j];
			if (typeof later === "string") break;
			if (!Array.isArray(later)) after = later?.op;
		}
		const list = steps
			.slice(k + 1)
			.find((later) => typeof later === "object" && !Array.isArray(later) && !["&&", "||", "|"].includes(later.op));
		const background = typeof list === "object" && !Array.isArray(list) && list.op === "&";
		// plain: not after `||` or `|`, not piped or sent to the background, not in a compound body, and after `&&` only
		// when all that follows is in the same chain (so it runs only if this did)
		const plain =
			certain &&
			compound === 0 &&
			before !== "||" &&
			before !== "|" &&
			after !== "|" &&
			!background &&
			(before !== "&&" || oneChain(steps, k + 1));
		if (state.opened !== undefined) {
			const targets = (lexLine(step) ?? []).flatMap((token) => ("redirect" in token ? [token.redirect] : []));
			if (targets.length > 0) state.opened.push({ targets, shell: state.dirs });
		}
		for (const argv of stepWords(step)) walkArgv(argv, state, depth, out, plain, plain && after === "&&" && oneChain(steps, k + 1));
	}
}

/** Words of a line whose redirects may not open where their own command starts: compound commands, functions, directory stacks. */
const UNPAIRED_WORDS = new Set([
	"if",
	"then",
	"elif",
	"else",
	"fi",
	"while",
	"until",
	"for",
	"select",
	"do",
	"done",
	"case",
	"esac",
	"function",
	"coproc",
	"pushd",
	"popd",
]);

/**
 * Each redirect of a line with the directories the shell opens it in: the session cwd, and where it is when the
 * redirect's own command starts (an `env -C` moves only the command). Undefined when that can't be told for every
 * redirect: a group, a subshell, a substitution, a heredoc, a compound command, or an unknown directory.
 */
export function redirectPlaces(command: string, cwd: string): Array<{ target: string; dirs: Dir[] }> | undefined {
	const tokens = command.length <= MAX_COMMAND_LENGTH ? lexLine(command) : null;
	if (
		tokens === null ||
		tokens.some((token) => ("op" in token ? /^[(){}]$/.test(token.op) : "word" in token && UNPAIRED_WORDS.has(token.word)))
	)
		return undefined;
	const opened: Opened[] = [];
	walkScript(command, { ...startIn(cwd), opened }, 0, [], true);
	const places = opened.flatMap(({ targets, shell }) => targets.map((target) => ({ target, dirs: [...new Set<Dir>([cwd, ...shell])] })));
	const typed = tokens.flatMap((token) => ("redirect" in token ? [token.redirect] : []));
	// the walk must account for every redirect of the line, and know each directory
	if (
		JSON.stringify(places.map((place) => place.target)) !== JSON.stringify(typed) ||
		places.some((place) => place.dirs.includes(undefined))
	)
		return undefined;
	return places;
}

/** Records one command with the directories it may run in, applies its `cd`, then walks the commands it runs itself. `plain` and `chained` as in stepDirs. */
function walkArgv(argv: string[], state: DirState, depth: number, out: WalkedUnit[], plain: boolean, chained = false): void {
	const stripped =
		stripPrefixes(
			argv,
			argv.map(() => false),
			false,
		)?.argv ?? argv;
	// a bare `env` (options and NAME=value words only) prints the environment: keep it as a unit
	const unit = stripped.length > 0 ? stripped : basename(argv[0] ?? "") === "env" ? argv : [];
	if (unit.length === 0) return;
	const shell = state.dirs;
	// `env -C <dir> cmd` loses its flag when the launcher is stripped
	const prefix = argv.slice(0, argv.length - unit.length);
	const env = prefix.findIndex((word) => basename(word) === "env");
	const moved = env === -1 ? [] : chdirValues("env", prefix.slice(env + 1));
	const dirs = movedBy(shell, moved);
	const runs = runsIn(unit, dirs);
	out.push({ unit, shell, dirs, runs, repos: namedRepos(unit, prefix, runs) });
	// `env cd d` and `! cd d` are not plain either: a launcher's `cd` does not move this shell
	const sure = plain && !prefix.includes("!");
	plain &&= prefix.every((word) => word === "builtin" || word === "command" || word === "time" || ASSIGNMENT.test(word));
	stepDirs(unit, state, plain, sure, chained && sure);
	if (depth >= 4) return;
	const [root = "", ...args] = unit;
	const child = (): DirState => (sure ? { ...state, dirs: runs } : maybe(state, runs));
	if (SHELLS.has(basename(root))) {
		const script = shellScript(args);
		if (script !== undefined) walkScript(script, child(), depth + 1, out, true);
	}
	// `eval` runs in this shell: its `cd` stays. It is not walked again as a runner (nested `eval`s would double each time)
	if (root === "eval") return walkScript(args.join(" "), state, depth + 1, out, plain);
	if (root === "rtk") {
		const [sub, ...rest] = args.slice(args.findIndex((a) => !a.startsWith("-")));
		if (sub === "run" || RTK_RUNNERS.has(sub ?? "")) {
			if (rest.length > 0) walkScript(rest.join(" "), child(), depth + 1, out, true);
			// `rtk cd d` is a process of its own, but whether rtk's hook rewrote a plain `cd` is not known: it may move
		} else
			for (const inner of rtkInnerUnits(args, depth)) {
				const moves = DIR_CHANGERS.has(inner[0] ?? "");
				walkArgv(inner, moves ? state : child(), depth + 1, out, sure && !moves, chained && sure && !moves);
			}
	}
	// the command a runner or launcher runs (`exec make deploy`, `ionice sudo id`)
	for (const inner of runnerInner(unit)) walkScript(inner.map(shellWord).join(" "), child(), depth + 1, out, true);
}

/**
 * True for a relative path of a place nobody knows (`cd "$X" && cat .netrc`, `cat "$X/.netrc"`, `cd ~-`) that ends
 * like a secret under home, in whole segments. Only endings that start with a dot count: `auth.json` alone does not.
 */
export function endsLikeHomeSecret(word: string, dir: Dir): boolean {
	const expanded = expandHome(word, homedir(), dir);
	const unknown =
		expanded.startsWith("$") ||
		(dir === undefined && !expanded.startsWith("/")) ||
		(dir?.startsWith("/~") === true && !expanded.startsWith("/"));
	if (!unknown) return false;
	const path = `/${expanded
		.split("/")
		.filter((part) => part !== "" && part !== ".")
		.join("/")}/`;
	return SECRET_HOME_PATHS.some((entry) => {
		const parts = entry.split("/");
		return parts.some((part, k) => part.startsWith(".") && path.includes(`/${parts.slice(k).join("/")}/`));
	});
}

/** The path the kernel opens for a word whose `..` climbs through a link (`link/../x`); undefined otherwise. */
export function physicalPath(word: string, base: string): string | undefined {
	const path = expandHome(word, homedir(), base);
	if (!DOTDOT.test(path) || !climbsThroughLink(path, base)) return undefined;
	try {
		return realpathSync.native(path.startsWith("/") ? path : `${base}/${path}`);
	} catch {
		return undefined;
	}
}

/** `isSecretFile` for a word of a command that runs in `dir` (undefined = unknown: also judged from the session cwd). */
export function isSecretFrom(word: string, dir: Dir, ctx: SecretContext | undefined): boolean {
	const at: SecretContext = { ...ctx, cwd: dir ?? ctx?.cwd };
	if (isSecretFile(word, at)) return true;
	if (at.cwd === undefined) return false;
	const physical = physicalPath(word, at.cwd);
	return (physical !== undefined && isSecretFile(physical, at)) || (ctx?.cwd !== undefined && endsLikeHomeSecret(word, dir));
}

/** Root, a top-level dir, or home. */
function isCriticalPath(resolved: string): boolean {
	return resolved === "/" || dirname(resolved) === "/" || resolved === homedir();
}

/**
 * rm/rmdir targeting a critical path: `/`, top-level
 * dirs, home, the cwd or a parent, `*` at the cwd root, a glob under a
 * variable. Recursive deletes of variable targets or paths outside the cwd
 * also count. `rm -rf build` inside the cwd does not, and neither does a
 * literal target inside the session scratch dir (the dir itself still does).
 */
export function isDangerousRm(args: string[], projectCwd: string, cwd: string | undefined, scratchDir?: string): boolean {
	let recursive = false;
	let endOfOptions = false;
	const targets: string[] = [];
	for (const a of args) {
		if (!endOfOptions && a === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && a.startsWith("-") && a !== "-") {
			if (a === "--recursive" || /^-[a-zA-Z]*[rR]/.test(a)) recursive = true;
			continue;
		}
		targets.push(a);
	}
	return targets.some((t) => {
		if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?\/\*?$/.test(t)) return true; // "$X"/* or "$X"/
		if (t.includes("$")) return recursive; // unresolvable target
		const target = t === "*" ? "." : t.endsWith("/*") ? t.slice(0, -2) || "/" : t;
		// relative target after a `cd` that can't be resolved
		if (cwd === undefined && !/^[/~]/.test(target)) return recursive;
		const resolved = resolvePath(target, cwd ?? "/");
		if (isCriticalPath(resolved)) return true;
		if (scratchDir !== undefined && !climbsThroughLink(expandHome(target), cwd ?? "/") && isStrictlyInsideScratch(resolved, scratchDir))
			return false;
		// the session cwd, the directory the command cd'ed into, or a parent of either
		const dirs = cwd === undefined ? [projectCwd] : [projectCwd, cwd];
		if (dirs.some((d) => resolved === resolve(d) || isInside(resolve(d), resolved))) return true;
		return recursive && !isInside(resolved, resolve(projectCwd));
	});
}

/**
 * `find <paths> -delete` starting at a critical path or outside the session
 * cwd. Filters make it narrower than `rm -rf`, so `find . -name '*.log'
 * -delete` inside the cwd is fine.
 */
export function isDangerousFindDelete(args: string[], projectCwd: string, cwd: string | undefined): boolean {
	return findRoots(args).some((p) => {
		if (p.includes("$")) return true;
		if (cwd === undefined && !/^[/~]/.test(p)) return true;
		const resolved = resolvePath(p, cwd ?? "/");
		return isCriticalPath(resolved) || !isInside(resolved, resolve(projectCwd));
	});
}

/** `find` words that leave every file in place to be deleted; `-mindepth` also takes a number. */
const FIND_UNNARROWING = new Set(["-depth", "-xdev", "-mount", "-print", "-delete"]);

/**
 * `find . -delete` or `-exec rm` with nothing that narrows it, from a repository root or above the project:
 * it takes `.git` with it (ADR 0003). Any other test or action means it is not known to.
 */
export function wipesRepository(args: string[], projectCwd: string, cwd: string | undefined): boolean {
	let k = 0;
	while (/^-([HLP]|D|O\d*)$/.test(args[k] ?? "")) k += args[k] === "-D" ? 2 : 1;
	while (k < args.length && !/^[-(!]/.test(args[k] ?? "")) k++;
	let removes = false;
	for (; k < args.length; k++) {
		const word = args[k] ?? "";
		if (word === "-delete") removes = true;
		else if (FIND_EXEC.has(word) && basename(args[k + 1] ?? "") === "rm") {
			removes = true;
			while (k < args.length && args[k] !== ";" && args[k] !== "+") k++;
		} else if (word === "-mindepth" || (word === "-type" && args[k + 1] === "f")) k++;
		else if (!FIND_UNNARROWING.has(word)) return false;
	}
	const project = resolve(projectCwd);
	return (
		removes &&
		findRoots(args).some((root) => {
			if (cwd === undefined && !/^[/~]/.test(root)) return false;
			const resolved = resolvePath(root, cwd ?? "/");
			// a worktree's `.git` is a file
			return existsSync(resolve(resolved, ".git")) || (resolved !== project && isInside(project, resolved));
		})
	);
}

/** Word that names a path, for protected-path detection in bash. */
export function looksLikePath(word: string): boolean {
	return word.includes("/") || word.startsWith(".") || word.startsWith("~");
}

/**
 * Words the command passes quoted, with no unquoted glob, brace or `$` in them (`'a*b'`): the shell does not
 * expand them, so the star cap does not apply. Only top-level words are read; a word also seen unquoted counts
 * as unquoted, and a command the tokenizer rejects has none (every word is capped).
 */
export function quotedLiteralWords(command: string): Set<string> {
	const quoted = new Set<string>();
	const unquoted = new Set<string>();
	const segments = command.length <= MAX_COMMAND_LENGTH ? tokenize(command) : null;
	for (const segment of segments ?? []) {
		segment.argv.forEach((word, i) => (segment.globs[i] === true ? unquoted : quoted).add(word));
	}
	for (const word of unquoted) quoted.delete(word);
	return quoted;
}

/**
 * True when an unquoted `[` is followed, in the same word, by a quoted or escaped member before its `]`. Brackets
 * wholly inside quotes (`'["a"]'`) and the `[` test command don't count. A quote left open counts, to be safe.
 */
export function hidesBracketMember(command: string, depth = 0): boolean {
	const loose = /\[[^\s\]]*[\\'"]/;
	if (!loose.test(command)) return false;
	const { text } = extractStdinFeeds(command);
	let open = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if (c === "\\") {
			if (open && text[i + 1] !== "\n") return true;
			i++;
		} else if (c === "'" || c === '"') {
			if (open) return true;
			const escapes = c === '"' || text[i - 1] === "$";
			let j = i + 1;
			while (j < text.length && text[j] !== c) j += escapes && text[j] === "\\" ? 2 : 1;
			if (j >= text.length) return true;
			i = j;
		} else if (c === "#" && (i === 0 || /[\s;&|(]/.test(text[i - 1] as string))) {
			while (i + 1 < text.length && text[i + 1] !== "\n") i++;
		} else if (c === "[") open = true;
		else if (c === "]" || /[\s;&|<>()]/.test(c)) open = false;
	}
	return depth >= 4 ? loose.test(command) : substitutionScripts(text).some((script) => hidesBracketMember(script, depth + 1));
}

/**
 * True when `resolved` lies in the OS temp dir, judged by realpath, so a link
 * in the temp dir to a file elsewhere is not in it (and a link from elsewhere
 * into the temp dir is). Both spellings of the temp dir are compared (on macOS
 * /var is /private/var), by path segment: /tmpfoo is not in /tmp. Reads there
 * need no grant (pi's own output files, scratch files of other tools); writes,
 * deletes and secret names are judged by their own rules.
 */
export function isInTempDir(resolved: string): boolean {
	const real = realpathLoose(resolved);
	const temp = tmpdir();
	return isInside(real, resolve(temp)) || isInside(real, realpathLoose(temp));
}

/** walkUnits without the directory changes themselves: one entry per command and directory it may start in. */
export function unitsWithDirs(command: string, ctx: PathContext): Array<{ unit: string[]; dir: Dir }> {
	return walkUnits(command, ctx.cwd)
		.filter(({ unit }) => !DIR_CHANGERS.has(basename(unit[0] ?? "")))
		.flatMap(({ unit, dirs }) => dirs.map((dir) => ({ unit, dir })));
}

/**
 * True when every directory the command may work in is known and part of the project, the scratch dir or, for git,
 * a granted repository: where a remembered or project rule applies. A `cd` runs nothing, so it is not asked.
 */
export function runsAtHome(
	argv: readonly string[],
	dirs: readonly Dir[],
	cwd: string | undefined,
	scratch: Scratch | undefined,
	gitRepos?: readonly string[],
): boolean {
	const name = basename(argv[0] ?? "");
	if (cwd === undefined || DIR_CHANGERS.has(name)) return true;
	const home = (at: Dir): boolean => {
		if (at === undefined) return false;
		if (at === cwd) return true;
		return (
			isInProject(realpathLoose(at), cwd) ||
			(scratch !== undefined && isInsideScratch(at, scratch)) ||
			(name === "git" && inGrantedRepo(at, gitRepos))
		);
	};
	// `make -f /etc/Makefile` runs what that file says: the file has to be there too
	const files = projectFiles(name, argv.slice(1));
	const runs = runsIn(argv, dirs);
	if (!namedRepos(argv, [], runs).every(home)) return false;
	return runs.every((at) => home(at) && files.every((file) => file === "-" || home(dirFrom(file, at))));
}
