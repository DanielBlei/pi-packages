import { accessSync, constants, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { PYTHON_PROBLEMS, analyzePythonScript, hazardInterpreter, type PythonEffects } from "../python.ts";
import { pythonHazards, UNREAD } from "../python-hazard.ts";
import { expandHome, gitRepoRootOf, isKeeperTempPath, isSharedScratchPath, realpathLoose } from "../bash/paths.ts";
import { isInTempDir, unitsWithDirs } from "../bash/walk.ts";
import { runsElsewhere } from "../modes/command-names.ts";
import { stripPrefixes } from "../bash/prefix.ts";
import { isReadOnlyCommand } from "../bash/verdict.ts";
import { isSecretCommand } from "../bash/secrets.ts";
import { PROBLEMS, OversizeRefusal, Refusal, type ExpandOptions } from "./limits.ts";
import { lex, type Lexed, type Unit, type Word } from "./lex.ts";
import { ENV_CHDIR, PYTHON_WORD, allMoves, looseScripts, pythonDirs } from "./loose.ts";
import { ASSIGN_WORD, DIR_BUILTINS, hasOwn, keywordsBefore, rawOf } from "./render.ts";
import {
	MAX_SCRIPT_BYTES,
	PLACE_RUN,
	PLACE_WRITE,
	PY_FLAG,
	PY_PIPED_ON,
	isInterpreterWord,
	scanPython,
	type PySegment,
} from "./python-scan.ts";

/**
 * What the inline python of `command` visibly does, as shell lines (python-hazard.ts), each behind the `cd`s
 * written before the script so relative paths are judged where it runs. Read by hazard checks only.
 * Where those `cd`s do not tell the whole story (`env -C d`, `pushd d`, `cd -P d`), the lines are listed again
 * behind each directory the walker finds for the script. Script files are looked for in `expanded` too, where a
 * variable or a loop names them.
 * In a place nobody knows (`cd "$X"`, `env -C "$X"`), every line is listed there too, so a delete asks as the
 * shell's own would. Behind the fuller list of written moves only a line that names a secret is listed.
 */
export function pythonHazardLines(command: string, options: Pick<ExpandOptions, "cwd" | "env">, expanded?: string): string[] {
	let segments: PySegment[] = [];
	try {
		segments = scanPython(command);
	} catch {
		// a shape the strict scanner refuses: the loose finder below reads it
	}
	// the `cd`s written before an invocation; the loose finder's offset can be the separator right after one
	const movesBefore = (start: number): string => {
		const moves = command.slice(0, start).match(/\bcd\s+(?:'[^']*'|"[^"$`\\]*"|[A-Za-z0-9_.~\/-]+)(?=\s*(?:&&|;|\n|$))/g) ?? [];
		return moves.map((move) => `${move} && `).join("");
	};
	// one entry per script and directory: the two finders usually see the same invocation
	const runs = new Map<string, { script: string; prefix: string; moved: string }>();
	for (const { script, start } of [...segments.filter((seg) => seg.writes !== true), ...looseScripts(command)]) {
		const prefix = movesBefore(start);
		const moved = allMoves(command.slice(0, start));
		const key = `${prefix}\0${moved}\0${script.trim()}`;
		if (!runs.has(key)) runs.set(key, { script, prefix, moved });
	}
	const files = [command, ...(expanded === undefined ? [] : [expanded])].flatMap((text) => scriptFiles(text, options.cwd));
	if (runs.size === 0 && files.length === 0) return [];
	const pathEnv = options.env.PATH ?? "";
	const interpreter = hazardInterpreter(pathEnv, options.cwd);
	// nothing to read it with: unread code asks
	if (interpreter === undefined) return ['rm -- "$PK_UNRESOLVED"'];
	const units = unitsWithDirs(command, { cwd: options.cwd });
	// only a secret counts behind the fuller list of moves, which may name moves the script never makes
	const secretOnly = (line: string): string[] => (isSecretCommand(line, { cwd: options.cwd }) ? [line] : []);
	const lines = [...runs.values()].flatMap(({ script, prefix, moved }) => {
		// when `prefix` says all that moves the script, it is enough
		const dirs = moved === prefix && !ENV_CHDIR.test(command) ? [] : pythonDirs(units, script).filter((dir) => dir !== options.cwd);
		// the words after the script, where the walker shows it whole
		const unit = units.find((u) => u.unit.includes(script))?.unit;
		const argv = unit === undefined ? [] : ["-c", ...unit.slice(unit.indexOf(script) + 1).map(argument)];
		return pythonHazards(script, interpreter, pathEnv, argv).flatMap((line) => {
			const there = moved !== prefix ? secretOnly(moved + line) : [];
			const walked = dirs.flatMap((dir) =>
				dir === undefined ? [`cd "$PK_UNRESOLVED" && ${line}`] : [`cd '${dir.replace(/'/g, "'\\''")}' && ${line}`],
			);
			return [prefix + line, ...there, ...walked];
		});
	});
	for (const { script, dir, own, argv } of files) {
		const there = dir === options.cwd ? "" : `cd '${dir.replace(/'/g, "'\\''")}' && `;
		for (const line of pythonHazards(script, interpreter, pathEnv, argv)) lines.push(there + (own ? asProjectTarget(line) : line));
	}
	return [...new Set(lines)];
}

interface FileRun {
	/** As the command names it. */
	name: string;
	script: string;
	dir: string;
	/** A script of the project. */
	own: boolean;
	/** `sys.argv`, where its words are literal. */
	argv: (string | null)[];
}

/** A word as python gets it; null when the shell may still change it. */
const argument = (word: string): string | null => (/[$`*?[\]{}~]/.test(word) ? null : word);

/**
 * Files the heredocs of `command` write, read loosely: hazard checks only. `sure`: nothing in front can skip the write,
 * so a file that was there before is not what runs.
 */
function heredocFiles(command: string): Array<{ target: string; script: string; sure: boolean }> {
	const found: Array<{ target: string; script: string; sure: boolean }> = [];
	for (const m of command.matchAll(/<<(-?)[ \t]*\\?(['"]?)([A-Za-z_][\w.-]*)\2/g)) {
		const start = command.lastIndexOf("\n", m.index) + 1;
		const eol = command.indexOf("\n", m.index);
		if (eol < 0) continue;
		const line = command.slice(start, eol);
		const word = String.raw`('[^'\n]*'|"[^"\n]*"|[^\s;&|<>()'"]+)`;
		const target = new RegExp(String.raw`(?:(?<![0-9&>])>\|?[ \t]*|\btee[ \t]+)${word}`).exec(line)?.[1]?.replace(/^(['"])(.*)\1$/, "$2");
		if (target === undefined) continue;
		const body: string[] = [];
		for (const text of command.slice(eol + 1).split("\n")) {
			if ((m[1] === "-" ? text.replace(/^\t+/, "") : text) === m[3]) break;
			body.push(text);
		}
		const before = command.slice(0, start).trimEnd();
		const sure =
			/^cat[ \t]/.test(line) &&
			!/(?:\\|&|\|)$/.test(before) &&
			!/(?:^|[\n;&|])[ \t]*(?:if|for|while|until|case|\{|\()/.test(command.slice(0, start)) &&
			!line.includes(">>");
		found.push({ target, script: body.join("\n"), sure });
	}
	return found;
}

/** The first python script file `command` runs that was not read to its end, and why; undefined when all were. */
export function unreadScript(
	command: string,
	{ cwd, env }: Pick<ExpandOptions, "cwd" | "env">,
): { name: string; large: boolean } | undefined {
	const large: string[] = [];
	const files = scriptFiles(command, cwd, large);
	if (large[0] !== undefined) return { name: large[0], large: true };
	const pathEnv = env.PATH ?? "";
	const interpreter = files.length === 0 ? undefined : hazardInterpreter(pathEnv, cwd);
	if (interpreter === undefined) return undefined;
	// the same scans the rules judged: `pythonHazards` keeps its answers, a failed one included
	const unread = files.find(({ script, argv }) => pythonHazards(script, interpreter, pathEnv, argv).includes(UNREAD));
	return unread === undefined ? undefined : { name: unread.name, large: false };
}

/** The python script files `command` runs, with the directories they run in. One that can't be read is left out (UNKNOWN-2); the names of those too large go to `large`. */
function scriptFiles(command: string, cwd: string, large?: string[]): FileRun[] {
	if (!/python/.test(command)) return [];
	const written = heredocFiles(command);
	const found: FileRun[] = [];
	const units = unitsWithDirs(command, { cwd });
	// what another machine or a container is told to run; the walker lists it as a command of its own
	const elsewhere = units
		.filter(({ unit }) => unit[0] === "ssh" || runsElsewhere(basename(unit[0] ?? ""), unit.slice(1)))
		.map(({ unit }) => unit.join("\0"));
	for (const { unit, dir = cwd } of units) {
		// a run stands where a command does: `grep python x.py` and `ssh host python3 x.py` run no file of this machine
		const words = stripPrefixes(unit, [], false)?.argv ?? unit;
		if (!PYTHON_WORD.test(words[0] ?? "")) continue;
		const far = elsewhere.findIndex((words) => words.endsWith(`\0${unit.join("\0")}`));
		if (far >= 0) {
			elsewhere.splice(far, 1);
			continue;
		}
		let k = 1;
		while (/^-(?:[XW].*|[A-Za-z]+|-[a-z].*)$/.test(words[k] ?? "") && !/^-[A-Za-z]*[cm]$/.test(words[k] ?? ""))
			k += /^-[A-Za-z]*[XW]$|^--check-hash-based-pycs$/.test(words[k] ?? "") ? 2 : 1;
		if (words[k] === "--") k++;
		const name = words[k];
		if (name === undefined || name.startsWith("-")) continue;
		// `~` and `$HOME` reach this place unexpanded
		const at = (word: string): string => resolve(dir, expandHome(word, homedir(), dir));
		const file = at(name);
		const made = written.filter(({ target }) => basename(target) === basename(name));
		const scripts = made.map(({ script }) => script);
		if (!made.some(({ target, sure }) => sure && at(target) === file && surelyWritten(file)))
			try {
				scripts.push(readScript(realpathSync(file)));
			} catch (error) {
				// not there yet, or not a script that can be read
				if (error instanceof OversizeRefusal) large?.push(name);
			}
		const argv = words.slice(k).map(argument);
		for (const script of scripts) found.push({ name, script, dir, own: isProjectDir(dirname(file), cwd), argv });
	}
	return found;
}

/**
 * A line of a project script whose target the script computes: judged as if the target were a file of the project, so
 * only a danger the line names counts (RUN-2). That covers a script the scan did not finish too: agentic mode asks
 * `unreadScript` about it (AGENT-11).
 */
const asProjectTarget = (line: string): string => line.replace(/"\$PK_(?:UNRESOLVED|UNREAD)"|\$PK_UNRESOLVED/g, "pk-computed");

/** A unit (also behind `do`, `then`, …) that runs a python script file. */
export function isFileRun(text: string, u: Unit): boolean {
	return fileRunAt(text, u.words.slice(keywordsBefore(u))) !== undefined;
}

export function isConstruct(c: { text: string }, u: Unit): boolean {
	if (u.words.length === 0) return false;
	if (isFileRun(c.text, u)) return true;
	if (["for", "if", "while"].includes(rawOf(c, u.words[0] as Word))) return true;
	if (u.redirs.some((r) => r.kind === "in")) return true;
	return u.words.every((w) => ASSIGN_WORD.test(rawOf(c, w)));
}

const PY_PATH = /^[\x20-\x7e]+$/;

const PY_PATTERN = /^[A-Za-z0-9_\-./*?[\]]+$/;

const PY_GLOB = /^[A-Za-z0-9_\-./+@:*?[\]!^]+$/;

/** `cat -- reads; ls -- lists; ls -- walked | xargs cat; find roots; touch -- writes`, or `true` when the script has no effect. */
function effectProgram(effects: PythonEffects, cwd: string): string {
	const quote = (path: string): string => {
		if (!PY_PATH.test(path) || path.includes("'")) throw new Refusal(PROBLEMS.pyPath(path));
		return `'${path}'`;
	};
	const list = (path: string): string => {
		if (!/[*?[]/.test(path)) return quote(path);
		if (!PY_GLOB.test(path) || path.startsWith("~")) throw new Refusal(PROBLEMS.pyPath(path));
		return path;
	};
	// A pattern is judged by the classifier as an unquoted shell glob. A dotfile pattern (`d/.*`) is
	// name-only there and always looks like a secret read, so it is replaced by the dotfiles that exist now.
	const pattern = (path: string): string[] => {
		if (!PY_PATTERN.test(path)) throw new Refusal(PROBLEMS.pyPath(path));
		const slash = path.lastIndexOf("/");
		const dir = slash < 0 ? "." : path.slice(0, slash) || "/";
		const last = path.slice(slash + 1);
		if (path.split("/").includes("..") || last.startsWith("?") || last.startsWith("[")) throw new Refusal(PROBLEMS.pyPath(path));
		if (!last.startsWith(".") || /[*?[]/.test(dir)) return [path];
		let names: string[];
		let re: RegExp;
		try {
			re = new RegExp(
				`^${last
					.replace(/[.+^${}()|\\]/g, "\\$&")
					.replace(/\*/g, "[^/]*")
					.replace(/\?/g, "[^/]")}$`,
			);
			names = readdirSync(resolve(cwd, dir));
		} catch {
			return [path];
		}
		return names
			.filter((name) => name.startsWith(".") && re.test(name))
			.map((name) => quote(slash < 0 ? name : `${path.slice(0, slash + 1)}${name}`));
	};
	const parts: string[] = [];
	const cats = [...effects.reads.map(quote), ...(effects.patterns ?? []).flatMap(pattern)];
	if (cats.length > 0) parts.push(`cat -- ${cats.join(" ")}`);
	if (effects.lists.length > 0) parts.push(`ls -- ${effects.lists.map(list).join(" ")}`);
	// names that reach a path outside a plain loop get the secret walk of a piped file list
	for (const root of effects.walked ?? []) parts.push(`ls -- ${quote(root)} | xargs cat`);
	// `find` takes no `--` before its roots: one that reads as an option or an expression gets `./`
	if (effects.trees !== undefined)
		parts.push(`find ${effects.trees.map((root) => quote(/^[-!(),]/.test(root) ? `./${root}` : root)).join(" ")}`);
	if (effects.writes.length > 0) parts.push(`touch -- ${effects.writes.map(quote).join(" ")}`);
	return parts.length === 0 ? "true" : parts.join("; ");
}

/** A `cd` target that means what it says: no expansion, glob, `~` or option. */
const CD_TARGET = /^(?:[A-Za-z0-9_.\/+@:,=-]+|'[A-Za-z0-9_.\/+@:,= -]+'|"[A-Za-z0-9_.\/+@:,= -]+")$/;

/** A directory that can be written in front of an effect path, quoted or not. */
const PLAIN_DIR = /^[A-Za-z0-9_.\/+@:,=-]+$/;

/** Stands where the python segment is when the walker is asked for its directory. */
const HERE = "pk-here";

/** True for `cd <literal>` or `cd -- <literal>`, with nothing but /dev/null redirects. */
function isPlainCd(text: string, unit: Unit, env: ExpandOptions["env"]): boolean {
	const raws = unit.words.map((w) => text.slice(w.start, w.end));
	const [head, target = "", ...rest] = raws[1] === "--" ? [raws[0], ...raws.slice(2)] : raws;
	const cooked = unit.words.at(-1)?.cooked ?? "";
	if (head !== "cd" || rest.length > 0 || !CD_TARGET.test(target) || cooked.startsWith("-")) return false;
	// CDPATH sends a bare name somewhere else
	if (hasOwn(env, "CDPATH") && !/^(?:\/|\.\.?(?:\/|$))/.test(cooked)) return false;
	return unit.redirs.every((r) => r.kind === "dup" || r.target?.cooked === "/dev/null");
}

/**
 * The directory the python at the end of `prefix` runs in. With a `cd` in front it must be certain: every command
 * before the script is joined by `&&`, each is a plain `cd` or read-only, and the directory it lands in exists
 * inside the project or its repository. Anything less refuses.
 */
function pythonRunDir(prefix: string, options: ExpandOptions): string {
	const lexed = lex(prefix, false);
	const units = lexed?.units ?? [];
	const mover = units.flatMap((u) => u.words).find((w) => DIR_BUILTINS.has(w.cooked))?.cooked;
	// a command word that is a variable may be a `cd`
	const hidden = units
		.map((u) => u.words.find((w) => w.cooked !== "do" && !ASSIGN_WORD.test(w.cooked))?.cooked)
		.find((word) => word?.includes("$") === true);
	if (lexed !== null && mover === undefined && hidden === undefined) return options.cwd;
	const refusal = new Refusal(hidden === undefined ? PROBLEMS.pyDir(mover ?? "cd") : PROBLEMS.pyHidden(hidden));
	if (lexed === null || hidden !== undefined) throw refusal;
	// the script runs only if every `cd` did: all joined by `&&`. Else one `cd`, reached whatever came before it,
	// into a directory that is there.
	const certain = units.every((unit) => unit.sepOp === "&&");
	const movers = units.filter((unit) => unit.words.some((w) => DIR_BUILTINS.has(w.cooked)));
	for (const [k, unit] of units.entries()) {
		if (unit.sepOp !== "&&" && unit.sepOp !== ";" && unit.sepOp !== "\n") throw refusal;
		const moves = movers.includes(unit);
		if (moves ? !isPlainCd(prefix, unit, options.env) : !isReadOnlyCommand(prefix.slice(unit.start, unit.end), options.cwd)) throw refusal;
		if (moves && !certain && (movers.length > 1 || (k > 0 && (units[k - 1] as Unit).sepOp === "&&"))) throw refusal;
	}
	const dirs = new Set(
		unitsWithDirs(`${prefix}${HERE}`, { cwd: options.cwd })
			.filter(({ unit }) => unit[0] === HERE)
			.map(({ dir }) => dir),
	);
	// the walker also lists the directory of a `cd` that failed; this one can't
	if (!certain && dirs.size === 2) dirs.delete(options.cwd);
	const [dir] = dirs;
	if (dirs.size !== 1 || dir === undefined || !isRunDir(dir, options)) throw refusal;
	return dir;
}

/**
 * True for an existing directory that can be entered and where analyzed python may run: the project or its
 * repository, a directory of this user in temp, or a directory granted for reading. The analyzer then refuses a script
 * that could load a module from it.
 */
function isRunDir(dir: string, options: ExpandOptions): boolean {
	if (isProjectDir(dir, options.cwd)) return true;
	if (!PLAIN_DIR.test(dir)) return false;
	try {
		if (!statSync(dir).isDirectory()) return false;
		accessSync(dir, constants.X_OK);
		if (isSharedScratchPath(dir)) return true;
		const real = realpathSync(dir);
		if (real !== dir || openToOthers(real)) return false;
		// a directory of this user in temp, which is handed over (READ-1)
		if (process.getuid !== undefined && statSync(real).uid === process.getuid() && isInTempDir(real)) return true;
		return options.allReads === true || (options.readDirs ?? []).some((top) => real === top || real.startsWith(`${top}/`));
	} catch {
		return false;
	}
}

/** True for a directory where another user could put a file in place of one of ours. */
function openToOthers(dir: string): boolean {
	const st = statSync(dir);
	return (st.mode & 0o002) !== 0 && (st.mode & 0o1000) === 0;
}

/** True for an existing directory of the project or its repository that no link below the cwd leads to. */
function isProjectDir(dir: string, cwd: string): boolean {
	if (dir === cwd) return true;
	if (!PLAIN_DIR.test(dir)) return false;
	try {
		const root = realpathSync(cwd);
		const real = realpathSync(dir);
		if (real !== (dir.startsWith(`${cwd}/`) ? root + dir.slice(cwd.length) : dir) || !statSync(real).isDirectory()) return false;
		return [root, gitRepoRootOf(cwd)].some((top) => top !== undefined && (real === top || real.startsWith(`${top}/`)));
	} catch {
		return false;
	}
}

/** The effects of a script that runs in `dir`, as the shell in the session cwd would have to name them. */
function effectsIn(effects: PythonEffects, dir: string): PythonEffects {
	// `~` stays as written: the rules read it as home, the stricter reading
	const place = (path: string): string =>
		path.startsWith("/") || path.startsWith("~") ? path : path === "." ? dir : `${dir}/${path.replace(/^(?:\.\/)+/, "")}`;
	return {
		reads: effects.reads.map(place),
		lists: effects.lists.map(place),
		writes: effects.writes.map(place),
		...(effects.patterns === undefined ? {} : { patterns: effects.patterns.map(place) }),
		...(effects.trees === undefined ? {} : { trees: effects.trees.map(place) }),
		...(effects.walked === undefined ? {} : { walked: effects.walked.map(place) }),
	};
}

/** `command` with each script segment as one placeholder command, to expand around it. */
export function withPlaces(command: string, segments: readonly PySegment[]): string {
	if (segments.length > 0 && (command.includes(PLACE_RUN) || command.includes(PLACE_WRITE))) throw new Refusal(PROBLEMS.internal);
	let text = "";
	let at = 0;
	for (const [k, seg] of segments.entries()) {
		if (seg.start < at || seg.end < seg.start) throw new Refusal(PROBLEMS.pySegments);
		text += `${command.slice(at, seg.start)}${seg.writes === true ? PLACE_WRITE : PLACE_RUN}${k}${seg.tail}`;
		at = seg.end;
	}
	return text + command.slice(at);
}

/** What bash passes for `word` when nothing in it is expanded; undefined when something may be. */
function literalWord(text: string, word: Word): string | undefined {
	for (const piece of word.pieces) {
		const part = text.slice(piece.start, piece.end);
		if (piece.ctx === "plain" ? !/^[A-Za-z0-9_.\/+@:,=%^-]*$/.test(part) : piece.ctx === "double" && part.includes("$")) return undefined;
	}
	return word.cooked;
}

/** The index of the FILE word of `python3 [flags] FILE [args]`, or undefined when the unit is not one. */
function fileRunAt(text: string, words: readonly Word[]): number | undefined {
	const head = words[0];
	if (head === undefined || text.slice(head.start, head.end) !== head.cooked || !isInterpreterWord(head.cooked)) return undefined;
	let k = 1;
	while (PY_FLAG.test(words[k]?.cooked ?? "")) k++;
	const file = words[k];
	return file === undefined || file.cooked.startsWith("-") ? undefined : k;
}

/** The text of a script file that may be judged: a plain file of this user, of bounded size and valid UTF-8. */
function readScript(path: string): string {
	const refuse = (why: string): never => {
		throw new Refusal(why);
	};
	let st;
	try {
		st = lstatSync(path);
	} catch {
		return refuse("no such file");
	}
	if (!st.isFile()) return refuse("not a regular file");
	if (process.getuid !== undefined && st.uid !== process.getuid()) return refuse("the file belongs to another user");
	if (st.size > MAX_SCRIPT_BYTES) throw new OversizeRefusal(`larger than ${MAX_SCRIPT_BYTES / 1024} KB`);
	try {
		if (openToOthers(dirname(path))) return refuse("other users can write in its directory");
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
		return text.includes("\0") ? refuse("not plain text") : text;
	} catch (error) {
		if (error instanceof Refusal) throw error;
		return refuse("not readable as UTF-8");
	}
}

/** True when a write somewhere in `busy` may land where python looks for `dir`'s modules. */
function isBusy(dir: string, busy: readonly (string | undefined)[] | undefined): boolean {
	return busy?.some((path) => path === undefined || path === dir || path.startsWith(`${dir}/`)) ?? false;
}

/** The file a `cat > file` heredoc writes, resolved in `dir`. */
function writtenScript(text: string, u: Unit, dir: string): string {
	const redir = u.redirs[0];
	const path = redir?.target === undefined ? undefined : literalWord(text, redir.target);
	if (
		u.words.length !== 1 ||
		u.redirs.length !== 1 ||
		path === undefined ||
		redir?.kind !== "out" ||
		!/^>[^>&|]/.test(text.slice(redir.start))
	)
		throw new Refusal(PROBLEMS.pyHeredoc);
	return resolve(dir, path);
}

/** Long options by which a command reads file names from its input, which it also takes shortened. */
const NAME_OPTIONS = ["--files0-from", "--files-from", "--stdin", "--batch", "--batch-check", "--batch-command", "--pathspec-from-file"];
const NOT_READERS = new Set(["grep", "egrep", "fgrep", "rg"]);
const LAUNCHERS = new Set(["rtk", "env", "command", "nice", "nohup", "busybox", "timeout", "stdbuf"]);

/** True for a command that reads files named on its input, which python computed and nobody has judged. */
function readsNames(u: Unit): boolean {
	const words = u.words.map((w) => w.cooked);
	if (words.some((word) => ["xargs", "parallel"].includes(basename(word)))) return true;
	const head = basename(words.find((word) => !LAUNCHERS.has(basename(word)) && !ASSIGN_WORD.test(word)) ?? "");
	if (NOT_READERS.has(head)) return false;
	if (head === "file" && words.some((word) => /^-[A-Za-z]*f/.test(word))) return true;
	return words.some((word) => {
		const name = word.split("=")[0] as string;
		return (
			/^-files0-from$/.test(name) || (name.length > 2 && name.startsWith("--") && NAME_OPTIONS.some((option) => option.startsWith(name)))
		);
	});
}

/**
 * True when a command that runs after unit `k` is only reached once `k` has run: nothing in front of `k` can skip it,
 * or all that follows up to `to` is joined to it by `&&`.
 */
function surelyRuns(units: readonly Unit[], k: number, to: number): boolean {
	const ends = (u: Unit | undefined): boolean => u === undefined || u.sepOp === ";" || u.sepOp === "\n";
	const last = (units[k] as Unit).sepOp;
	if (last !== "&&" && !ends(units[k])) return false;
	let start = k;
	while (start > 0 && !ends(units[start - 1])) start--;
	// a `cd` in front is one `pythonRunDir` has found to succeed
	if (units.slice(start, k).every((u) => u.sepOp === "&&" && u.words[0]?.cooked === "cd")) return true;
	return units.slice(start, to).every((u) => u.sepOp === "&&");
}

/** True when a redirect onto `path` replaces what is there, so an older file is never what runs. */
function surelyWritten(path: string): boolean {
	let st;
	try {
		st = statSync(path);
	} catch {
		// not there: without the write there is nothing to run
		return true;
	}
	try {
		accessSync(path, constants.W_OK);
		return st.isFile();
	} catch {
		return false;
	}
}

/** What the runs of a command have done so far, for the next one to be judged on. */
interface Placed {
	/** Scripts the command writes, by path, and the unit that does. */
	created: Map<string, { script: string; unit: number }>;
	loose: number;
	wrote: boolean;
	/** Why the first script file that was left as typed could not be read. */
	problem?: string;
}

/**
 * Replace every python run in the expanded `text` (a placeholder, or a script file) by its effect program. Inline python
 * that cannot be analyzed refuses the whole command. A script file that cannot stays as typed, and counts as one that may
 * write anything: the rules then read it, and the rest of the line, as they read any command.
 */
export function placePython(
	text: string,
	segments: readonly PySegment[],
	options: ExpandOptions,
	modules: Set<string>,
	moves: string | undefined,
): { text: string; problem?: string } {
	const { units } = lex(text, true) as Lexed;
	const segmentOf = (u: Unit, place: string): PySegment | undefined => {
		const word = u.words[0];
		const raw = word === undefined ? "" : text.slice(word.start, word.end);
		return raw.startsWith(place) ? segments[Number(raw.slice(place.length))] : undefined;
	};
	const runs = units.map((u) => segmentOf(u, PLACE_RUN) !== undefined || fileRunAt(text, u.words) !== undefined);
	const writes = units.map((u) => segmentOf(u, PLACE_WRITE) !== undefined);
	if (!runs.includes(true) && !writes.includes(true)) return { text };
	/** Some other command of the line may put a file where python looks for modules. */
	const othersWrite =
		units.some(
			(u, k) =>
				!runs[k] &&
				!writes[k] &&
				!DIR_BUILTINS.has(u.words[0]?.cooked ?? "") &&
				!isReadOnlyCommand(text.slice(u.start, u.end), options.cwd),
		) || units.some((u) => u.sepOp === "&");
	const placed: Placed = { created: new Map(), loose: 0, wrote: false };
	let out = "";
	let at = 0;
	// what the shell runs before a script, with each earlier script as a command that does nothing
	let before = "";
	for (const [k, u] of units.entries()) {
		if (!runs[k] && !writes[k]) continue;
		before += text.slice(at, u.start);
		out += text.slice(at, u.start);
		at = u.end;
		if (writes[k]) {
			const dir = pythonRunDir(before, options);
			const target = writtenScript(text, u, dir);
			if (!PY_PATH.test(target) || target.includes("'")) throw new Refusal(PROBLEMS.pyPath(target));
			placed.created.set(target, { script: (segmentOf(u, PLACE_WRITE) as PySegment).script, unit: k });
			out += `true > '${target}'`;
			before += "true";
			continue;
		}
		const segment = segmentOf(u, PLACE_RUN);
		const judge = (): string => {
			if (moves !== undefined) throw new Refusal(moves);
			return judgeRun(text, units, k, segment, pythonRunDir(before, options), othersWrite, placed, options, modules);
		};
		if (segment !== undefined) {
			out += judge();
			before += "true";
			continue;
		}
		try {
			out += judge();
			before += "true";
		} catch (error) {
			if (!(error instanceof Refusal)) throw error;
			placed.problem ??= error.message;
			placed.wrote = true;
			out += text.slice(u.start, u.end);
			before += text.slice(u.start, u.end);
		}
	}
	// a later python that writes may still run beside an earlier one in a pipe
	if (placed.wrote && placed.loose > 0 && runs.filter(Boolean).length > 1) throw new Refusal(PROBLEMS.pyOther);
	return { text: out + text.slice(at), ...(placed.problem === undefined ? {} : { problem: placed.problem }) };
}

/** The effect program of the python run `units[k]`, or a Refusal. */
function judgeRun(
	text: string,
	units: readonly Unit[],
	k: number,
	segment: PySegment | undefined,
	dir: string,
	othersWrite: boolean,
	placed: Placed,
	options: ExpandOptions,
	modules: Set<string>,
): string {
	const u = units[k] as Unit;
	const fileAt = segment === undefined ? (fileRunAt(text, u.words) as number) : 0;
	const argv = u.words.slice(segment === undefined ? fileAt : 1).map((w) => literalWord(text, w));
	if (argv.some((word) => word === undefined)) throw new Refusal(PROBLEMS.pyArgv);
	if (u.redirs.some((r) => r.kind === "in" || (r.kind === "out" && r.target?.cooked !== "/dev/null"))) throw new Refusal(PROBLEMS.pyArgv);
	if (u.sepOp === "&") throw new Refusal(PROBLEMS.pyBackground);
	// what the script prints would name files nobody has judged
	for (let j = k; units[j]?.sepOp === "|"; j++)
		if (units[j + 1] !== undefined && readsNames(units[j + 1] as Unit)) throw new Refusal(PROBLEMS.pyXargs);
	const fed = k > 0 && (units[k - 1] as Unit).sepOp === "|";
	if (fed && segment !== undefined && segment.piped !== true) throw new Refusal(PROBLEMS.pyPipe);
	if (fed && segment === undefined && !PY_PIPED_ON.test(text.slice(u.end))) throw new Refusal(PROBLEMS.pyPipe);
	const name = segment === undefined ? (argv[0] as string) : "";
	const file = resolve(dir, name);
	const fromFile = <T>(read: () => T): T => {
		try {
			return read();
		} catch (error) {
			throw error instanceof Refusal ? new Refusal(PROBLEMS.pyFile(name, error.message)) : error;
		}
	};
	const written = segment === undefined ? placed.created.get(file) : undefined;
	// another spelling of a file this line writes would read what is on disk now
	if (segment === undefined && written === undefined && placed.created.size > 0) throw new Refusal(PROBLEMS.pyOther);
	// a write that may not happen leaves the file that is on disk
	if (written !== undefined && !(surelyRuns(units, written.unit, k) && surelyWritten(file))) throw new Refusal(PROBLEMS.pyOther);
	const made = written?.script;
	const script = segment?.script ?? made ?? fromFile(() => readScript(file));
	const moduleDir = segment !== undefined ? dir : made !== undefined ? dirname(file) : realpathSync(dirname(file));
	// parallel writes are recorded by their real path
	const realDir = realpathLoose(moduleDir);
	// the project's own inline runs keep their rule: nothing is written there unasked but by calls that asked
	const strict = segment === undefined || isKeeperTempPath(moduleDir) || !isProjectDir(moduleDir, options.cwd);
	if (strict && (othersWrite || placed.wrote)) throw new Refusal(PROBLEMS.pyOther);
	if (strict && isBusy(realDir, options.busyDirs)) throw new Refusal(PROBLEMS.pyBusy);
	const interpreter = segment === undefined ? (u.words[0] as Word).cooked : segment.interpreter;
	const verdict = analyzePythonScript(script, {
		runDir: dir,
		sessionDir: options.cwd,
		moduleDir,
		// every part of every path: a link may lead it into the module directory
		allModules: strict,
		created: [...placed.created.keys()].flatMap((path) => path.split("/")).filter((part) => part !== ""),
		argv: segment === undefined ? (argv as string[]) : [segment.argv0, ...(argv as string[])],
		scratch: typeof options.scratch === "object" ? options.scratch.own : options.scratch,
		shared: typeof options.scratch === "object",
		env: options.env,
		allowWhile: options.pythonWhile === true,
		stdinData: fed,
		...(interpreter === undefined || interpreter === "python3" ? {} : { python: interpreter }),
	});
	if (!verdict.ok)
		throw new Refusal(
			segment === undefined && verdict.problem !== PYTHON_PROBLEMS.whileNeedsGrant()
				? PROBLEMS.pyFile(name, verdict.problem)
				: verdict.problem,
		);
	const redirects = u.redirs.map((r) => ` ${text.slice(r.start, r.end)}`).join("");
	// the script file is read too, so a secret or an outside one is judged
	const effects =
		segment === undefined && made === undefined ? { ...verdict.effects, reads: [name, ...verdict.effects.reads] } : verdict.effects;
	const program = effectProgram(dir === options.cwd ? effects : effectsIn(effects, dir), dir) + redirects;
	if (strict) {
		placed.loose++;
		modules.add(realDir);
	}
	placed.wrote ||= verdict.effects.writes.length > 0;
	return program;
}
