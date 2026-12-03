/**
 * Program expander: turns a bash command with top-level literal assignments
 * and `for` loops into the straight-line text `P` that the rules judge.
 *
 *   x=docs; for f in a b; do wc -l $x/$f; done   ->   wc -l docs/a; wc -l docs/b
 *
 * This is a security boundary: `P` is read by the permission rules, so every
 * doubt is a refusal. A refusal returns the ORIGINAL text plus a `problem`, so
 * callers see exactly today's input. A command without a `for` loop or a
 * standalone assignment is returned untouched and without a problem.
 *
 * The expander has its own small lexer (`tokenize` drops the quote context it
 * needs) and checks its result against `tokenize` at the end: `tokenize(P)`
 * must succeed and must split `P` into the same simple commands and words.
 * `cmd < path` (a literal path) is judged as `cat path | cmd`, and a loop over
 * an unquoted glob expands against the cwd when `options.globs` is set.
 * A whole-unit `python3 -c '<script>'` (or `"<script>"` that bash passes on unchanged), `python3 - <<'DELIM'` or `cat <<'DELIM' | python3` (also `python`, `python3.N` and an
 * absolute path to one, with flags `-uBIEsSq`) is replaced by the
 * effect program of `analyzePythonScript` (`cat -- reads; ls -- lists; touch -- writes`). A `-c` script may
 * follow a pipe, whose output it reads as data; the producer stays in the text and is judged like any command, and
 * what the script prints may go only to `head` or `tail`.
 */

import { accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { analyzePythonScript, hazardInterpreter, PYTHON_PROBLEMS, type PythonEffects } from "./python.ts";
import { pythonHazards } from "./python-hazard.ts";
import {
	escapedInDouble,
	gitRepoRootOf,
	hasSubstitution,
	isInsideScratch,
	isInTempDir,
	isKeeperTempPath,
	isReadOnlyCommand,
	isSharedScratchPath,
	isSecretCommand,
	launchedCommand,
	LITERAL_PATH_CHARS,
	maskScratchHeredocs,
	MAX_COMMAND_LENGTH,
	nestedScripts,
	tokenize,
	unitsWithDirs,
	unparseableReason,
	type Scratch,
} from "./utils.ts";

export interface ExpandOptions {
	cwd: string;
	scratch?: Scratch;
	env: Readonly<Record<string, string | undefined>>;
	/** Expand `for` loops over unquoted globs against `cwd` (a session grant). Without it such a loop is refused. */
	globs?: boolean;
	/** Accept `while` loops in inline python (a session grant). */
	pythonWhile?: boolean;
	/** Directories a grant lets the session read (every one with `allReads`): analyzed python may run there. */
	readDirs?: readonly string[];
	allReads?: boolean;
	/** Where calls that are still running may be writing; undefined in the list is anywhere. */
	busyDirs?: readonly (string | undefined)[];
	/** The text is only for hazard checks: output redirects are kept, so `d=.git; echo > $d/x` expands. Allow rules never read it. */
	hazard?: boolean;
}

export interface Program {
	text: string;
	changed: boolean;
	problem?: string;
	/** Directories whose files the analyzed python would load: a write there while it runs is not judged by this text. */
	modules?: readonly string[];
}

/** A word of `env`'s own: a flag (with an attached value), a `-C`/`-u` value, or an assignment. No two read one word two ways. */
const ENV_VALUE = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|<>"'=])`;
const ENV_WORDS = String.raw`(?:\s+(?:(?:-C|--chdir|-u|--unset)\s+(?!-)${ENV_VALUE}+|-(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|<>"'])*|[A-Za-z_]\w*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|<>"'])*))*`;
/** Where a command word can start for the loose finder: a separator, a shell's `-c "`, or a runner before it. */
const LOOSE_HEAD = String.raw`(?:^|[;&|(\n{]\s*|\b(?:ba|z|da)?sh\s+-[a-z]*c\s+["']|\benv${ENV_WORDS}\s+|\b(?:rtk(?:\s+proxy)?|nice|nohup|time|exec|command|xargs|then|do|else|uv\s+run|poetry\s+run|pipenv\s+run|timeout\s+\S+)\s+|\b[A-Za-z_][A-Za-z0-9_]*=\S*\s+)\s*`;
const LOOSE_PYTHON = String.raw`(?:[A-Za-z0-9_.~\/-]*\/)?(?:i?python[0-9.]*)`;
const QUOTED = String.raw`(?:'([^']*)'|"((?:\\[^]|[^"\\])*)")`;

/** The text of a quoted word matched by QUOTED (single-quoted is as is; double-quoted loses its escapes). */
function dequoted(single: string | undefined, double: string | undefined): string {
	return single ?? (double ?? "").replace(/\\(["\\$`])/g, "$1");
}

/**
 * Python source in the shapes the strict scanner refuses (extra words, redirects, unquoted or `<<-`
 * heredocs, here-strings, `echo … | python3`, `$(…)`, runners). Only for the hazard scan, where finding
 * too much costs a prompt and finding too little runs unread code.
 */
function looseScripts(command: string): Array<{ script: string; start: number }> {
	const found: Array<{ script: string; start: number }> = [];
	// the offset is the interpreter's own, so the `cd`s in front of it are all before it
	const interpreterAt = (text: string): number => Math.max(new RegExp(LOOSE_PYTHON).exec(text)?.index ?? 0, 0);
	const add = (m: RegExpMatchArray, start = (m.index ?? 0) + interpreterAt(m[0])): void =>
		void found.push({ script: dequoted(m[1], m[2]), start });
	const flags = String.raw`(?:\s+(?!-c\b)-[A-Za-z]+(?:\s+(?!-)[A-Za-z:._]+)?)*`;
	for (const m of command.matchAll(new RegExp(`${LOOSE_HEAD}${LOOSE_PYTHON}${flags}\\s+-[A-Za-z]*c\\s*${QUOTED}`, "g"))) add(m);
	for (const m of command.matchAll(new RegExp(`${LOOSE_HEAD}${LOOSE_PYTHON}[^\\n|;&<]*<<<\\s*${QUOTED}`, "g"))) add(m);
	// here the script comes first: the pipeline starts at `echo`
	for (const m of command.matchAll(
		new RegExp(`\\b(?:echo|printf)\\s+${QUOTED}\\s*\\|\\s*(?:env${ENV_WORDS}\\s+)?${LOOSE_PYTHON}(?![^\\n;&|]*\\s-c)`, "g"),
	))
		add(m, m.index ?? 0);
	const lines = command.split("\n");
	const reads = new RegExp(
		`(?:${LOOSE_HEAD}${LOOSE_PYTHON}(?=[\\s<])[^\\n|]*<<-?|<<-?[^\\n]*\\|\\s*(?:env${ENV_WORDS}\\s+)?${LOOSE_PYTHON})`,
	);
	let offset = 0;
	for (let k = 0; k < lines.length; k++) {
		const line = lines[k] ?? "";
		const start = offset;
		offset += line.length + 1;
		const delimiter = reads.test(line) ? /<<(?!<)-?\s*\\?(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line)?.[2] : undefined;
		if (delimiter === undefined) continue;
		const body: string[] = [];
		const tabbed = line.includes("<<-");
		const closes = (l: string): boolean => (tabbed ? l.replace(/^\t+/, "") : l) === delimiter;
		for (k++; k < lines.length && !closes(lines[k] ?? ""); k++) {
			body.push(lines[k] ?? "");
			offset += (lines[k] ?? "").length + 1;
		}
		offset += (lines[k] ?? "").length + 1;
		// `<<-` strips leading tabs
		found.push({ script: body.map((l) => (tabbed ? l.replace(/^\t+/, "") : l)).join("\n"), start: start + interpreterAt(line) });
	}
	return found;
}

/** A `cd`, `pushd` or `popd` where a command starts, with its options and the word it names. */
const ANY_MOVE =
	/(?=\\?(?:cd|pushd|popd))(?<=(?:^|[;&|(){}\n!]|\b(?:if|elif|while|until|then|do|else|builtin|command|time)\s|\s-[a-z]*c\s+["']|\beval\s+["']|\b[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]*[ \t])[ \t]*)\\?(cd|pushd|popd)(?![^\s;&|)<>"'])(?:[ \t]+(?:--|-[LPe@n]+)(?![^\s;&|)]))*(?:[ \t]+((?:"(?:\\[^]|[^"\\])*"|'[^']*'|\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|\\[^]|[^\s;&|<>()"'`\\])+))?/g;
/** A target under home: the directory walker knows where it is. */
const HOME_TARGET = /^("?)\$(?:HOME|\{HOME\})(?:\/[A-Za-z0-9_.\/-]*)?\1$/;

/** Every directory change written in `text`; one whose target can't be read is a `cd` to an unknown place. */
function allMoves(text: string): string {
	return [...text.matchAll(ANY_MOVE)]
		.map(([, name = "", target]) => {
			const known = target === undefined ? name === "cd" : HOME_TARGET.test(target) || !/[$`*?[{]/.test(target.replace(/'[^']*'/g, ""));
			const move = !known || name === "popd" ? 'cd "$PK_UNRESOLVED"' : target === undefined ? name : `${name} ${target}`;
			return `${move} && `;
		})
		.join("");
}

/** `env` with a directory of its own, which no `cd` shows. */
const ENV_CHDIR = /\benv\b[^\n;&|]*\s(?:-[A-Za-z0-9]*C|--chdir)/;
/** A python interpreter as a word of a command. */
const PYTHON_WORD = /^(?:.*\/)?i?python[0-9.]*$/;

/** The directories the walker finds for the python that runs `script`, or for every python when none names it. */
function pythonDirs(units: ReadonlyArray<{ unit: string[]; dir: string | undefined }>, script: string): Array<string | undefined> {
	const pythons = units.filter(({ unit }) => unit.some((word) => PYTHON_WORD.test(word)));
	const naming = pythons.filter(({ unit }) => unit.some((word) => word.includes(script.trim())));
	return [...new Set((naming.length > 0 ? naming : pythons).map(({ dir }) => dir))];
}

/**
 * What the inline python of `command` visibly does, as shell lines (python-hazard.ts), each behind the `cd`s
 * written before the script so relative paths are judged where it runs. Read by hazard checks only.
 * Where those `cd`s do not tell the whole story (`env -C d`, `pushd d`, `cd -P d`), the lines are listed again
 * behind each directory the walker finds for the script.
 * In a place nobody knows (`cd "$X"`, `env -C "$X"`), every line is listed there too, so a delete asks as the
 * shell's own would. Behind the fuller list of written moves only a line that names a secret is listed.
 */
export function pythonHazardLines(command: string, options: Pick<ExpandOptions, "cwd" | "env">): string[] {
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
	for (const { script, start } of [...segments, ...looseScripts(command)]) {
		const prefix = movesBefore(start);
		const moved = allMoves(command.slice(0, start));
		const key = `${prefix}\0${moved}\0${script.trim()}`;
		if (!runs.has(key)) runs.set(key, { script, prefix, moved });
	}
	const files = scriptFiles(command, options.cwd, segments);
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
		return pythonHazards(script, interpreter, pathEnv).flatMap((line) => {
			const there = moved !== prefix ? secretOnly(moved + line) : [];
			const walked = dirs.flatMap((dir) =>
				dir === undefined ? [`cd "$PK_UNRESOLVED" && ${line}`] : [`cd '${dir.replace(/'/g, "'\\''")}' && ${line}`],
			);
			return [prefix + line, ...there, ...walked];
		});
	});
	for (const { script, dir, own } of files) {
		const there = dir === options.cwd ? "" : `cd '${dir.replace(/'/g, "'\\''")}' && `;
		for (const line of pythonHazards(script, interpreter, pathEnv)) {
			// a script of the project is handed over: only a danger it names counts, not a target it computes (RUN-2)
			if (!own || !line.includes("$PK_UNRESOLVED")) lines.push(there + line);
		}
	}
	return [...new Set(lines)];
}

/** The python script files `command` runs, with the directories they run in. One that can't be read is left out (UNKNOWN-2). */
function scriptFiles(command: string, cwd: string, segments: readonly PySegment[]): Array<{ script: string; dir: string; own: boolean }> {
	if (!FILE_RUN.test(command)) return [];
	const found: Array<{ script: string; dir: string; own: boolean }> = [];
	for (const { unit, dir = cwd } of unitsWithDirs(command, { cwd })) {
		const at = unit.findIndex((word) => PYTHON_WORD.test(word));
		if (at < 0) continue;
		let k = at + 1;
		while (/^-(?:[XW]$|[A-Za-z]*$)/.test(unit[k] ?? "") && !/^-[A-Za-z]*[cm]$/.test(unit[k] ?? ""))
			k += /^-[XW]$/.test(unit[k] ?? "") ? 2 : 1;
		const name = unit[k];
		if (name === undefined || name.startsWith("-")) continue;
		const file = resolve(dir, name);
		// a file this line writes is read from the line
		const made = segments.filter((seg) => seg.writes === true && seg.tail.includes(basename(name))).map((seg) => seg.script);
		const scripts = [...made];
		try {
			scripts.push(readScript(realpathSync(file)));
		} catch {
			// not there yet, or not a script that can be read
		}
		for (const script of scripts) found.push({ script, dir, own: isProjectDir(dirname(file), cwd) });
	}
	return found;
}

/** Expanding `command` substitutes only shell variables and loops: no python script or `<` input is rewritten. */
export function isPlainShell(command: string): boolean {
	if (command.includes("<")) return false;
	try {
		return scanPython(command).length === 0 && !FILE_RUN.test(command);
	} catch {
		return false;
	}
}

/** The loop limits (plan D3). */
export const MAX_LOOP_WORDS = 16;
export const MAX_LOOP_BODIES = 64;
/** A loop over a glob may have this many words in all. */
export const MAX_GLOB_WORDS = 64;

/** Problem texts. Tests assert these exactly. */
export const PROBLEMS = {
	chars: "non-ASCII or control characters are not supported",
	substitution: "command substitution (`$(` or a backtick) is not supported",
	heredoc: "`<<` is not supported",
	dollarQuote: "`$'` and `$\"` quoting is not supported",
	braceOperator: "`${` with an operator is not supported",
	brackets: "`{`, `}`, `(` and `)` are not supported outside `${name}`",
	ifs: "assigning IFS is not supported",
	envVar: (key: string) => `\`${key}\` is set in the environment, so word splitting or startup files may differ`,
	backslash: "the command ends in a backslash",
	continuation: "a line continued inside a variable name or an operator is not supported",
	quote: "the command has an unterminated quote",
	separator: (op: string) => `\`${op}\` is not a supported separator`,
	empty: "an empty command next to a separator is not supported",
	onlyRedirect: "a command with only redirections is not supported",
	dangling: (op: string) => `the command ends after \`${op}\``,
	inputForm: "`<&`, `<>` and a descriptor before `<` are not supported",
	inputMany: "more than one `<` input redirection in a command is not supported",
	inputPath: "the `<` input is not a plain literal path",
	inputPipe: "`<` in a later stage of a pipe is not supported",
	redirectTarget: "a redirection has no target",
	redirectDup: "`>&` needs a file descriptor or `-`",
	rootBuiltin: (name: string) => `\`${name}\` can change variables or the shell, so it is not supported with variables or loops`,
	printfV: "`printf -v` sets a variable, so it is not supported with variables or loops",
	keyword: (word: string) => `\`${word}\` is a compound command, and only \`for\` loops are expanded`,
	array: "an array element assignment is not supported",
	assignMany: "an assignment together with other words, redirections or assignments is not supported",
	nameForm: (name: string) => `\`${name}\` is not a plain lowercase variable name`,
	nameUnderscore: "`_` is a special shell variable",
	nameEnv: (name: string) => `\`${name}\` is set in the environment`,
	nameSpecial: (name: string) => `\`${name}\` is a special shell variable`,
	plusEquals: (name: string) => `\`${name}+=\` appends to a variable, so it is not supported`,
	value: (name: string) => `the value of \`${name}\` is not a plain literal`,
	position: (name: string, op: string) => `\`${name}\` is set after \`${op}\`, so it may not be set when it is used`,
	follow: (name: string, op: string) => `\`${name}\` is followed by \`${op}\`, so it may not be set when it is used`,
	rebind: (name: string) => `\`${name}\` is set more than once`,
	use: (name: string) => `\`${name}\` is used outside the place where it is set`,
	joined: (name: string) => `\`$${name}\` is followed by a variable that would change its name`,
	tilde: (name: string) => `\`${name}\` is used right after \`~\``,
	digitRedirect: "a substitution would make a number into a redirection descriptor",
	newAssignment: "a substitution would create an assignment",
	bodyAssign: "an assignment in a loop body is not supported",
	loopPosition: (op: string) => `a \`for\` loop after \`${op}\` is not supported`,
	loopSyntax: "the loop is not of the form `for name in words; do body; done`",
	loopEmpty: "a `for` loop with no words is not supported",
	loopMany: (n: number) => `a \`for\` loop with ${n} words is not supported, the limit is ${MAX_LOOP_WORDS}`,
	loopWord: "a `for` loop word is not a plain literal",
	globNeedsGrant: "a `for` loop over a glob needs the loop-glob grant",
	globWord: "a glob in a `for` loop must be an unquoted plain pattern with a wildcard",
	globDir: "a glob in a `for` loop may have wildcards only in its last path segment",
	globStar: "`**` in a `for` loop glob is not supported",
	globClass: "a character class like `[:alpha:]` in a `for` loop glob is not supported",
	globCd: (word: string) => `\`${word}\` runs before a \`for\` loop over a glob, so the glob may match in another directory`,
	globWrite: (text: string) => `\`${text}\` is not read-only and runs before a \`for\` loop over a glob, so the glob may match other files`,
	globScratch: "a glob in a `for` loop may not list the scratch directory",
	globNone: (word: string) => `the glob \`${word}\` matches nothing`,
	globDash: (match: string) => `the glob match \`${match}\` starts with \`-\``,
	globChars: (match: string) => `the glob match \`${match}\` has a character that is not a plain path character`,
	globMany: (n: number) => `a \`for\` loop over a glob with ${n} words is not supported, the limit is ${MAX_GLOB_WORDS}`,
	loopJump: (word: string) => `\`${word}\` in a loop body is not supported`,
	loopBodies: `the loops unroll to more than ${MAX_LOOP_BODIES} bodies`,
	loopAfter: (op: string) => `a \`for\` loop followed by \`${op}\` is not supported`,
	loopTrailer: "only output redirections and one pipe may follow `done`",
	loopPipeCd: (word: string) => `\`${word}\` in the body of a piped loop would run in a subshell`,
	loopPipeTail: "the pipe tail of a loop must end at `;`, `&&`, `||` or a newline",
	pyDouble: "a double-quoted `python3 -c` script is analyzed only without `$`, a backtick or a backslash that bash rewrites",
	pyArgv: "`python3` with a script may only be followed by literal arguments, `2>&1` or `2>/dev/null`, and then `|`, `&&`, `||` or `;`",
	pyFile: (path: string, why: string) => `\`${path}\`: ${why}`,
	pyOther: "another command here may write what `python3` loads",
	pyXargs: "`xargs` would act on names that `python3` prints",
	pyBusy: "another call that is still running may write what `python3` loads",
	pyBackground: "`python3` followed by `&` is not analyzed",
	pyHeredoc:
		"a python heredoc needs a quoted plain-word delimiter (`<<'EOF'`, `<< 'EOF'` or `<<\"EOF\"`) with no `-`, `\\` or characters glued to the closing quote",
	pyHeredocWords:
		"after a python heredoc operator only `2>&1`, `2>/dev/null`, then `|`, `&&`, `||` or `;` and plain words (no quote, backslash, `#`, `$`, backtick or `<`) are analyzed",
	pySegments: "the python segments overlap",
	pyHeredocOpen: "the python heredoc has no closing delimiter line",
	pyPipe:
		"`python3` after a pipe is analyzed only as `cat <<'EOF' | python3`, any other producer feeds it input that is not in the command",
	pyDir: (word: string) => `\`${word}\` changes the directory, so the run directory of python3 may differ`,
	pyHidden: (word: string) =>
		`the command word \`${word}\` is a variable and may change the directory, so the run directory of python3 may differ`,
	pyPath: (path: string) => `the python path ${JSON.stringify(path)} cannot be written into the effect program`,
	leftover: (name: string) => `\`$${name}\` is still used in the expanded command`,
	tooLong: `the expanded command is longer than ${MAX_COMMAND_LENGTH} characters`,
	/** The classifier's own reason for the expanded text (`unparseableReason`). */
	notParsed: (expanded: string) => unparseableReason(expanded.trim()),
	mismatch: "the tokenizer splits the command differently than the expander",
	internal: "the expander failed",
};

class Refusal extends Error {}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

type QuoteContext = "plain" | "double" | "single";

interface Piece {
	start: number;
	end: number;
	ctx: QuoteContext;
}

interface Word {
	start: number;
	end: number;
	pieces: Piece[];
	/** Quotes removed, nothing else expanded. */
	cooked: string;
}

interface Redirect {
	start: number;
	end: number;
	kind: "out" | "dup" | "in";
	target?: Word;
}

interface Unit {
	/** Words that are not redirect operators or targets. */
	words: Word[];
	redirs: Redirect[];
	targets: Word[];
	/** First and last-end index of the unit's tokens. */
	start: number;
	end: number;
	/** Whitespace between the previous separator and this unit. */
	gap: string;
	/** `;`, `&&`, `||`, `|`, `&`, `\n`, or "" at the end of the text. */
	sepOp: string;
	sepStart: number;
	sepEnd: number;
	/** Set by `splitDo` on the lone `do` of `do\n body`. */
	doMarker?: boolean;
	/** True when the unit that held `do` also held the first body words. */
	doBody?: boolean;
}

interface Lexed {
	units: Unit[];
	/** Text after the last separator when no unit follows it. */
	trailing: string;
}

interface Site {
	start: number;
	end: number;
	name: string;
}

/**
 * Lex into units (simple commands) and words with quote context. Strict mode
 * throws a Refusal on anything outside the supported subset. Lenient mode only
 * finds the units, for deciding whether the command holds a construct; it
 * returns null for an unterminated quote.
 */
function lex(text: string, strict: boolean): Lexed | null {
	const units: Unit[] = [];
	let words: Word[] = [];
	let redirs: Redirect[] = [];
	let targets: Word[] = [];
	let tokStart = -1;
	let tokEnd = -1;
	let prevSepEnd = 0;
	let lastOp = "";
	let cur: { start: number; cooked: string; pieces: Piece[] } | null = null;
	let expect: Redirect | null = null;
	let inSingle = false;
	let inDouble = false;
	let i = 0;

	const fail = (message: string): void => {
		if (strict) throw new Refusal(message);
	};
	/** A continued line that bash joins before it reads a variable name or an operator: the halves are one token. */
	const checkJoin = (at: number): void => {
		if (/\$\{?\w*$|[|&;<>]$/.test(text.slice(0, at).replace(/(?:\\\n)+$/, ""))) fail(PROBLEMS.continuation);
	};
	const add = (ch: string, ctx: QuoteContext, idx: number): void => {
		if (cur === null) cur = { start: idx, cooked: "", pieces: [] };
		cur.cooked += ch;
		const last = cur.pieces[cur.pieces.length - 1];
		if (last !== undefined && last.ctx === ctx && last.end === idx) last.end = idx + 1;
		else cur.pieces.push({ start: idx, end: idx + 1, ctx });
	};
	const open = (idx: number): void => {
		if (cur === null) cur = { start: idx, cooked: "", pieces: [] };
	};
	const endWord = (at: number): void => {
		if (cur === null) return;
		const word: Word = { start: cur.start, end: at, pieces: cur.pieces, cooked: cur.cooked };
		cur = null;
		if (tokStart < 0) tokStart = word.start;
		tokEnd = at;
		if (expect !== null) {
			expect.target = word;
			expect.end = at;
			targets.push(word);
			expect = null;
		} else {
			words.push(word);
		}
	};
	const finishUnit = (op: string, sepStart: number, sepEnd: number): void => {
		endWord(sepStart);
		if (expect !== null) {
			fail(PROBLEMS.redirectTarget);
			expect = null;
		}
		// a line that holds only blanks or a comment is not a command
		if (op === "\n" && words.length === 0 && redirs.length === 0) return;
		if (words.length === 0) {
			fail(redirs.length === 0 ? PROBLEMS.empty : PROBLEMS.onlyRedirect);
		} else {
			units.push({
				words,
				redirs,
				targets,
				start: tokStart,
				end: tokEnd,
				gap: text.slice(prevSepEnd, tokStart),
				sepOp: op,
				sepStart,
				sepEnd,
			});
		}
		words = [];
		redirs = [];
		targets = [];
		tokStart = -1;
		tokEnd = -1;
		prevSepEnd = sepEnd;
		lastOp = op;
	};
	const redirectFrom = (opStart: number): void => {
		// `i` is on the first `>`
		i++;
		if (text[i] === ">") i++;
		const redir: Redirect = { start: opStart, end: i, kind: "out" };
		if (text[i] === "&") {
			i++;
			if (text[i] === "-") {
				i++;
			} else {
				const digits = i;
				while (i < text.length && /[0-9]/.test(text[i] ?? "")) i++;
				if (i === digits || (i < text.length && !" \t\n;&|<>".includes(text[i] as string))) fail(PROBLEMS.redirectDup);
			}
			redir.kind = "dup";
			redir.end = i;
		} else {
			expect = redir;
		}
		redirs.push(redir);
		if (tokStart < 0) tokStart = opStart;
		tokEnd = i;
	};

	while (i < text.length) {
		const ch = text[i] ?? "";
		if (inSingle) {
			if (ch === "'") inSingle = false;
			else add(ch, "single", i);
			i++;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && escapedInDouble(text[i + 1])) {
				// an escaped character is literal: never a variable, so it counts as single-quoted
				if (text[i + 1] === "\n") checkJoin(i);
				else add(text[i + 1] ?? "", "single", i + 1);
				i += 2;
				continue;
			}
			if (ch === '"') inDouble = false;
			else add(ch, "double", i);
			i++;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= text.length) fail(PROBLEMS.backslash);
			else if (text[i + 1] === "\n") checkJoin(i);
			else {
				open(i);
				add(text[i + 1] ?? "", "single", i + 1);
			}
			i += 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			open(i);
			if (ch === "'") inSingle = true;
			else inDouble = true;
			i++;
			continue;
		}
		if (ch === " " || ch === "\t") {
			endWord(i);
			i++;
			continue;
		}
		if (ch === "&" && text[i + 1] === ">") {
			endWord(i);
			const opStart = i;
			i++;
			redirectFrom(opStart);
			continue;
		}
		if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
			let op = ch;
			let opEnd = i + 1;
			const next = text[i + 1] ?? "";
			if (ch === ";" && ";&|".includes(next) && next !== "") {
				fail(PROBLEMS.separator(ch + next));
				opEnd = i + 2;
			} else if (ch === "&" && next === "&") {
				op = "&&";
				opEnd = i + 2;
			} else if (ch === "|" && next === "|") {
				op = "||";
				opEnd = i + 2;
			} else if (ch === "|" && next === "&") {
				fail(PROBLEMS.separator("|&"));
				opEnd = i + 2;
			}
			while (text[opEnd] === "\n") opEnd++;
			finishUnit(op, i, opEnd);
			i = opEnd;
			continue;
		}
		if (ch === "<") {
			const next = text[i + 1] ?? "";
			if (next !== "" && "&<>(".includes(next)) {
				fail(PROBLEMS.inputForm);
				endWord(i);
				i++;
				while (next === "<" && text[i] === "<") i++;
				continue;
			}
			if (expect !== null) {
				fail(PROBLEMS.redirectTarget);
				expect = null;
			}
			let opStart = i;
			if (
				cur !== null &&
				/^[0-9]$/.test((cur as { cooked: string }).cooked) &&
				text.slice((cur as { start: number }).start, i).length === 1
			) {
				fail(PROBLEMS.inputForm);
				opStart = (cur as { start: number }).start;
				cur = null;
			} else {
				endWord(i);
			}
			i++;
			const redir: Redirect = { start: opStart, end: i, kind: "in" };
			expect = redir;
			redirs.push(redir);
			if (tokStart < 0) tokStart = opStart;
			tokEnd = i;
			continue;
		}
		if (ch === ">") {
			let opStart = i;
			if (
				cur !== null &&
				/^[0-9]$/.test((cur as { cooked: string }).cooked) &&
				text.slice((cur as { start: number }).start, i).length === 1
			) {
				opStart = (cur as { start: number }).start;
				cur = null;
			} else {
				endWord(i);
			}
			redirectFrom(opStart);
			continue;
		}
		if (ch === "#" && cur === null) {
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}
		add(ch, "plain", i);
		i++;
	}

	if (inSingle || inDouble) {
		if (strict) throw new Refusal(PROBLEMS.quote);
		return null;
	}
	endWord(text.length);
	if (expect !== null) {
		fail(PROBLEMS.redirectTarget);
		expect = null;
	}
	let trailing = "";
	if (words.length === 0 && redirs.length === 0) {
		trailing = text.slice(prevSepEnd);
		if (strict && (lastOp === "&&" || lastOp === "||" || lastOp === "|")) throw new Refusal(PROBLEMS.dangling(lastOp));
	} else {
		finishUnit("", text.length, text.length);
	}
	return { units, trailing };
}

/** `$name` and `${name}` in unquoted or double-quoted parts of a word. */
function sitesIn(text: string, word: Word): Site[] {
	const sites: Site[] = [];
	for (const piece of word.pieces) {
		if (piece.ctx === "single") continue;
		for (let k = piece.start; k < piece.end; k++) {
			if (text[k] !== "$") continue;
			const rest = text.slice(k + 1, piece.end);
			if (rest.startsWith("{")) {
				const m = /^\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(rest);
				if (m !== null) {
					sites.push({ start: k, end: k + 1 + m[0].length, name: m[1] ?? "" });
					k += m[0].length;
				}
				continue;
			}
			const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
			if (m !== null) {
				sites.push({ start: k, end: k + 1 + m[0].length, name: m[0] });
				k += m[0].length;
			}
		}
	}
	return sites;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const VALUE_CLASS = LITERAL_PATH_CHARS.replace(",=", "");
// a quoted value may hold brackets: it is substituted as is, so an unquoted use of it still refuses
const LITERAL_VALUE = new RegExp(`^(?:([${VALUE_CLASS}]+)|'([${VALUE_CLASS}(){}]+)'|"([${VALUE_CLASS}(){}]+)")$`);
const NAME_FORM = /^[a-z_][a-z0-9_]*$/;
const DENIED_NAMES = new Set([
	"path",
	"cdpath",
	"fpath",
	"manpath",
	"module_path",
	"http_proxy",
	"https_proxy",
	"ftp_proxy",
	"all_proxy",
	"no_proxy",
]);
const LOOP_LIMIT_OPS_BEFORE = new Set(["", ";", "\n", "&&", "||"]);
const ASSIGN_PREV_OPS = new Set(["", ";", "\n"]);
const ASSIGN_NEXT_OPS = new Set([";", "&&", "\n", ""]);
const LOOP_NEXT_OPS = new Set([";", "&&", "||", "\n", ""]);
/** D3 roots, plus the builtins that run another builtin or leave the shell. */
const ROOT_BUILTINS = new Set([
	"read",
	"export",
	"unset",
	"declare",
	"typeset",
	"local",
	"readonly",
	"let",
	"eval",
	"source",
	".",
	"set",
	"shift",
	"getopts",
	"mapfile",
	"readarray",
	"command",
	"builtin",
	"exec",
	"wait",
]);
const KEYWORDS = new Set([
	"for",
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"while",
	"until",
	"do",
	"done",
	"case",
	"esac",
	"select",
	"function",
	"time",
	"coproc",
]);
const DIR_BUILTINS = new Set(["cd", "pushd", "popd"]);
const ASSIGN_WORD = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)/;

function hasOwn(env: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(env, key);
}

/** `text` without its quoted parts and escaped characters: what the shell reads as syntax. An open quote keeps the rest. */
function unquoted(text: string): string {
	return text.replace(/\\[^]|'[^']*'|"(?:[^"\\]|\\[^])*"/g, "");
}

/** Checks of the raw text, before and after expansion. */
function checkText(text: string): void {
	if (!/^[\x20-\x7e\n\t]*$/.test(text)) throw new Refusal(PROBLEMS.chars);
	if (hasSubstitution(text)) throw new Refusal(PROBLEMS.substitution);
	if (text.includes("<<")) throw new Refusal(PROBLEMS.heredoc);
	if (text.includes("$'") || text.includes('$"')) throw new Refusal(PROBLEMS.dollarQuote);
	if (/\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/.test(text)) throw new Refusal(PROBLEMS.braceOperator);
	if (/[(){}]/.test(unquoted(text.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "")))) throw new Refusal(PROBLEMS.brackets);
	if (/(?:^|[^A-Za-z0-9_])ifs\+?=/i.test(text)) throw new Refusal(PROBLEMS.ifs);
}

interface Cx {
	text: string;
	opts: ExpandOptions;
	units: Unit[];
	bound: Set<string>;
	env: Readonly<Record<string, string | undefined>>;
	bodies: number;
	assignWords: number;
	everBound: Set<string>;
}

interface Mode {
	body: boolean;
	noCd: boolean;
}

function rawOf(c: { text: string }, w: Word): string {
	return c.text.slice(w.start, w.end);
}

function firstKind(c: Cx, u: Unit): "for" | "done" | "other" {
	const w = u.words[0];
	if (w === undefined) return "other";
	const raw = rawOf(c, w);
	return raw === "for" ? "for" : raw === "done" ? "done" : "other";
}

function leadingAssignments(raws: readonly string[]): number {
	let n = 0;
	while (n < raws.length && ASSIGN_WORD.test(raws[n] ?? "")) n++;
	return n;
}

function checkName(c: Cx, name: string): void {
	if (name === "_") throw new Refusal(PROBLEMS.nameUnderscore);
	// a single capital (`P=/dir`) is no shell or bash special; longer capitals may be, so they stay refused
	if (!NAME_FORM.test(name) && !/^[A-Z]$/.test(name)) throw new Refusal(PROBLEMS.nameForm(name));
	if (hasOwn(c.env, name)) throw new Refusal(PROBLEMS.nameEnv(name));
	if (DENIED_NAMES.has(name)) throw new Refusal(PROBLEMS.nameSpecial(name));
}

/** The literal a value or loop word stands for, or null. */
function literalOf(raw: string): string | null {
	const m = LITERAL_VALUE.exec(raw);
	const content = m?.[1] ?? m?.[2] ?? m?.[3];
	if (content === undefined || content.startsWith("-")) return null;
	return content;
}

/** Replace `sites` inside [from, to) with their bound values. */
function renderSpan(c: Cx, from: number, to: number, sites: readonly Site[], bindings: ReadonlyMap<string, string>): string {
	let out = "";
	let at = from;
	for (const site of [...sites].filter((s) => s.start >= from && s.end <= to).sort((a, b) => a.start - b.start)) {
		const value = bindings.get(site.name);
		if (value === undefined) {
			if (c.bound.has(site.name)) throw new Refusal(PROBLEMS.use(site.name));
			// `$y$x` with `$y` left as it is: the value of `x` would become part of the name
			if (c.text[site.end - 1] !== "}" && sites.some((s) => s.start === site.end && /^\w/.test(bindings.get(s.name) ?? "")))
				throw new Refusal(PROBLEMS.joined(site.name));
			continue;
		}
		if (site.start > 0 && c.text[site.start - 1] === "~") throw new Refusal(PROBLEMS.tilde(site.name));
		out += c.text.slice(at, site.start) + value;
		at = site.end;
	}
	return out + c.text.slice(at, to);
}

function renderWord(c: Cx, w: Word, bindings: ReadonlyMap<string, string>): string {
	return renderSpan(c, w.start, w.end, sitesIn(c.text, w), bindings);
}

function unquote(raw: string): string {
	return raw.replace(/['"\\]/g, "");
}

/** A simple command with its words substituted; the checks that look at the result. */
function renderUnit(c: Cx, u: Unit, from: number, bindings: ReadonlyMap<string, string>, mode: Mode, prevOp: string): string {
	const sites = [...u.words, ...u.targets].flatMap((w) => sitesIn(c.text, w));
	const inputs = u.redirs.filter((r) => r.kind === "in");
	let text: string;
	if (inputs.length === 0) {
		text = renderSpan(c, from, u.end, sites, bindings);
	} else {
		// `cmd args < path` is judged as `cat path | cmd args`
		if (inputs.length > 1) throw new Refusal(PROBLEMS.inputMany);
		if (prevOp === "|") throw new Refusal(PROBLEMS.inputPipe);
		const redir = inputs[0] as Redirect;
		if (redir.target === undefined) throw new Refusal(PROBLEMS.redirectTarget);
		const path = literalOf(renderWord(c, redir.target, bindings));
		if (path === null) throw new Refusal(PROBLEMS.inputPath);
		const before = renderSpan(c, from, redir.start, sites, bindings).trimEnd();
		const after = renderSpan(c, redir.end, u.end, sites, bindings);
		text = `cat ${path} | ${before === "" ? after.trimStart() : before + after}`;
	}
	const originals = u.words.map((w) => rawOf(c, w));
	const rendered = u.words.map((w) => renderWord(c, w, bindings));
	if (leadingAssignments(rendered) !== leadingAssignments(originals)) throw new Refusal(PROBLEMS.newAssignment);
	u.words.forEach((w, n) => {
		if (rendered[n] !== originals[n] && /^[0-9]$/.test(rendered[n] ?? "") && c.text[w.end] === ">") {
			throw new Refusal(PROBLEMS.digitRedirect);
		}
	});
	c.assignWords += leadingAssignments(rendered);
	if (mode.body) {
		const root = unquote(rendered[0] ?? "");
		if (root === "break" || root === "continue") throw new Refusal(PROBLEMS.loopJump(root));
		if (mode.noCd && DIR_BUILTINS.has(root)) throw new Refusal(PROBLEMS.loopPipeCd(root));
	}
	return text;
}

function renderSeq(
	c: Cx,
	from: number,
	to: number,
	bindings: Map<string, string>,
	mode: Mode,
	firstPrevOp: string,
	forcedGap: string | undefined,
	dropLast: boolean,
): string {
	let out = "";
	let carry: string | null = null as string | null;
	let first = true;
	let k = from;
	while (k < to) {
		const u = c.units[k] as Unit;
		const prevOp = k === from ? firstPrevOp : (c.units[k - 1] as Unit).sepOp;
		let gap: string = carry ?? u.gap;
		carry = null;
		if (first && forcedGap !== undefined) gap = forcedGap;
		const head = u.words[0] as Word;
		const headCooked = head.cooked;

		if (firstKind(c, u) === "for") {
			const loop = renderLoop(c, k, to, bindings, mode, prevOp, dropLast);
			out += gap + loop.text;
			k = loop.next;
			first = false;
			continue;
		}
		if (KEYWORDS.has(headCooked)) throw new Refusal(PROBLEMS.keyword(headCooked));
		if (/^[A-Za-z_][A-Za-z0-9_]*\[/.test(rawOf(c, head))) throw new Refusal(PROBLEMS.array);

		const raws = u.words.map((w) => rawOf(c, w));
		const assigns = leadingAssignments(raws);
		if (assigns > 0 && assigns === u.words.length) {
			// a standalone assignment
			if (mode.body) throw new Refusal(PROBLEMS.bodyAssign);
			if (assigns > 1 || u.redirs.length > 0) throw new Refusal(PROBLEMS.assignMany);
			const m = ASSIGN_WORD.exec(raws[0] ?? "") as RegExpExecArray;
			const name = m[1] ?? "";
			if (m[2] === "+=") throw new Refusal(PROBLEMS.plusEquals(name));
			checkName(c, name);
			const value = literalOf((raws[0] ?? "").slice(m[0].length));
			if (value === null) throw new Refusal(PROBLEMS.value(name));
			if (!ASSIGN_PREV_OPS.has(prevOp)) throw new Refusal(PROBLEMS.position(name, prevOp));
			if (!ASSIGN_NEXT_OPS.has(u.sepOp)) throw new Refusal(PROBLEMS.follow(name, u.sepOp));
			if (c.everBound.has(name) || bindings.has(name)) throw new Refusal(PROBLEMS.rebind(name));
			c.everBound.add(name);
			bindings.set(name, value);
			carry = gap; // the unit and its separator vanish
			k++;
			continue;
		}
		if (assigns > 0 && mode.body) throw new Refusal(PROBLEMS.bodyAssign);

		const text = renderUnit(c, u, u.start, bindings, mode, prevOp);
		const closing = dropLast && k === to - 1 ? "" : c.text.slice(u.end, u.sepEnd);
		out += gap + text + closing;
		first = false;
		k++;
	}
	return out;
}

function renderLoop(
	c: Cx,
	k: number,
	to: number,
	bindings: Map<string, string>,
	mode: Mode,
	prevOp: string,
	dropLast: boolean,
): { text: string; next: number } {
	const units = c.units;
	const h = units[k] as Unit;
	if (!LOOP_LIMIT_OPS_BEFORE.has(prevOp)) throw new Refusal(PROBLEMS.loopPosition(prevOp));
	const nameWord = h.words[1];
	const inWord = h.words[2];
	if (
		h.redirs.length > 0 ||
		nameWord === undefined ||
		inWord === undefined ||
		rawOf(c, nameWord) !== nameWord.cooked ||
		rawOf(c, inWord) !== "in" ||
		(h.sepOp !== ";" && h.sepOp !== "\n")
	) {
		throw new Refusal(PROBLEMS.loopSyntax);
	}
	const name = nameWord.cooked;
	checkName(c, name);
	if (bindings.has(name)) throw new Refusal(PROBLEMS.rebind(name));
	const wordList = h.words.slice(3);
	if (wordList.length === 0) throw new Refusal(PROBLEMS.loopEmpty);
	const hasGlob = wordList.some((w) => isGlobWord(c, w));
	if (hasGlob && c.opts.globs !== true) throw new Refusal(PROBLEMS.globNeedsGrant);
	if (!hasGlob && wordList.length > MAX_LOOP_WORDS) throw new Refusal(PROBLEMS.loopMany(wordList.length));
	// a glob word stays as its pattern until the loop's extent is known
	const items = wordList.map((w): { value: string } | { pattern: string } => {
		if (isGlobWord(c, w)) return { pattern: renderWord(c, w, bindings) };
		const value = literalOf(renderWord(c, w, bindings));
		if (value === null) throw new Refusal(PROBLEMS.loopWord);
		return { value };
	});

	const marker = k + 1 < to ? (units[k + 1] as Unit) : undefined;
	if (marker === undefined || marker.doMarker !== true) throw new Refusal(PROBLEMS.loopSyntax);
	if (marker.doBody !== true && marker.sepOp !== "\n") throw new Refusal(PROBLEMS.loopSyntax);

	let doneIdx = -1;
	let depth = 1;
	for (let j = k + 2; j < to; j++) {
		const kind = firstKind(c, units[j] as Unit);
		if (kind === "for") depth++;
		else if (kind === "done" && --depth === 0) {
			doneIdx = j;
			break;
		}
	}
	if (doneIdx < 0 || doneIdx === k + 2) throw new Refusal(PROBLEMS.loopSyntax);
	const lastBody = units[doneIdx - 1] as Unit;
	if (lastBody.sepOp !== ";" && lastBody.sepOp !== "\n") throw new Refusal(PROBLEMS.loopSyntax);

	const d = units[doneIdx] as Unit;
	const doneWord = d.words[0] as Word;
	if (d.words.length !== 1 || d.start !== doneWord.start || d.redirs.some((r) => r.kind === "in")) throw new Refusal(PROBLEMS.loopTrailer);
	let group = "";
	if (d.redirs.length > 0) {
		const sites = d.targets.flatMap((w) => sitesIn(c.text, w));
		const from = (d.redirs[0] as Redirect).start;
		group = ` ${renderSpan(c, from, d.end, sites, bindings)}`;
	}
	const piped = d.sepOp === "|";
	if (piped) {
		// plain stages: every stage but the last ends at `|`, the last at a list separator
		for (let j = doneIdx + 1; ; j++) {
			const stage = j < to ? (units[j] as Unit) : undefined;
			if (stage === undefined || firstKind(c, stage) === "done") throw new Refusal(PROBLEMS.loopTrailer);
			if (stage.sepOp === "|") continue;
			if (!LOOP_NEXT_OPS.has(stage.sepOp)) throw new Refusal(PROBLEMS.loopPipeTail);
			break;
		}
	} else if (!LOOP_NEXT_OPS.has(d.sepOp)) {
		throw new Refusal(PROBLEMS.loopAfter(d.sepOp));
	}

	let values: string[];
	if (hasGlob) {
		const spaceOk = usesAreDoubleQuoted(c, name, k + 2, doneIdx);
		values = [];
		let checked = false;
		for (const item of items) {
			if ("value" in item) {
				values.push(item.value);
				continue;
			}
			checkGlobPattern(item.pattern);
			if (!checked) {
				checkGlobContext(c, k, doneIdx, mode.body);
				checked = true;
			}
			values.push(...expandGlobWord(c, item.pattern, spaceOk));
		}
		if (values.length > MAX_GLOB_WORDS) throw new Refusal(PROBLEMS.globMany(values.length));
	} else {
		values = items.map((item) => (item as { value: string }).value);
	}

	const bodyMode: Mode = { body: true, noCd: mode.noCd || piped };
	const copies: string[] = [];
	for (const value of values) {
		if (++c.bodies > MAX_LOOP_BODIES) throw new Refusal(PROBLEMS.loopBodies);
		const inner = new Map(bindings);
		inner.set(name, value);
		copies.push(renderSeq(c, k + 2, doneIdx, inner, bodyMode, ";", "", true));
	}
	c.everBound.add(name);
	const closing = dropLast && doneIdx === to - 1 ? "" : c.text.slice(d.end, d.sepEnd);
	return { text: copies.join("; ") + group + closing, next: doneIdx + 1 };
}

// ---------------------------------------------------------------------------
// Glob loops
// ---------------------------------------------------------------------------

/** An unquoted `*`, `?` or `[` in a loop word. */
function isGlobWord(c: { text: string }, w: Word): boolean {
	return w.pieces.some((p) => p.ctx === "plain" && /[*?[]/.test(c.text.slice(p.start, p.end)));
}

const GLOB_WORD_CHARS = /^[A-Za-z0-9_\-./+@:*?[\]!^]+$/;

/** Shape checks of a rendered glob word, before anything is read. */
function checkGlobPattern(pattern: string): void {
	if (!GLOB_WORD_CHARS.test(pattern) || !/[*?[]/.test(pattern)) throw new Refusal(PROBLEMS.globWord);
	const slash = pattern.lastIndexOf("/");
	if (/[*?[]/.test(pattern.slice(0, slash + 1))) throw new Refusal(PROBLEMS.globDir);
	if (pattern.includes("**")) throw new Refusal(PROBLEMS.globStar);
	if (/\[[:=.]/.test(pattern)) throw new Refusal(PROBLEMS.globClass);
}

/** Regular expression of one glob path segment (bash, C locale), or null when it has no wildcard. */
function segmentRegExp(segment: string): RegExp | null {
	let source = "";
	let wild = false;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i] as string;
		if (ch === "*") {
			source += ".*";
			wild = true;
		} else if (ch === "?") {
			source += ".";
			wild = true;
		} else if (ch === "[") {
			let j = i + 1;
			let negate = false;
			if (segment[j] === "!" || segment[j] === "^") {
				negate = true;
				j++;
			}
			const first = j;
			if (segment[j] === "]") j++;
			while (j < segment.length && segment[j] !== "]") j++;
			if (j >= segment.length) {
				source += "\\[";
				continue;
			}
			const set = segment.slice(first, j).replace(/[\\\]^[]/g, (m) => "\\" + m);
			source += "[" + (negate ? "^" : "") + set + "]";
			wild = true;
			i = j;
		} else {
			source += ch.replace(/[.+\-:@!^\]]/g, (m) => "\\" + m);
		}
	}
	if (!wild) return null;
	try {
		return new RegExp("^" + source + "$");
	} catch {
		throw new Refusal(PROBLEMS.globWord);
	}
}

/** Bash order in the C locale: by byte. The names are ASCII, so by code unit. */
function byteOrder(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** True when every use of `name` in the loop body is inside double quotes. */
function usesAreDoubleQuoted(c: Cx, name: string, from: number, to: number): boolean {
	for (let j = from; j < to; j++) {
		const u = c.units[j] as Unit;
		for (const w of [...u.words, ...u.targets]) {
			for (const site of sitesIn(c.text, w)) {
				if (site.name !== name) continue;
				const piece = w.pieces.find((p) => site.start >= p.start && site.start < p.end);
				if (piece?.ctx !== "double") return false;
			}
		}
	}
	return true;
}

/** The text of a unit as the read-only check should see it: structure and input redirects left out. */
function judgedText(c: Cx, u: Unit): string | null {
	if (u.doMarker === true || u.words.length === 0) return null;
	const kind = firstKind(c, u);
	if (kind === "for") return null;
	if (kind === "done") return u.redirs.length === 0 ? null : "true " + c.text.slice((u.redirs[0] as Redirect).start, u.end);
	const raws = u.words.map((w) => rawOf(c, w));
	if (leadingAssignments(raws) === raws.length) return null;
	const input = u.redirs.find((r) => r.kind === "in");
	if (input === undefined) return c.text.slice(u.start, u.end);
	return (c.text.slice(u.start, input.start) + c.text.slice(input.end, u.end)).trim();
}

/**
 * A glob is read once, here, so nothing that runs earlier may change which
 * files it names: no `cd`, and nothing that is not read-only (scratch writes
 * count). Inside another loop the later copies run after the other units
 * too, so every unit outside this loop counts.
 */
function checkGlobContext(c: Cx, k: number, doneIdx: number, nested: boolean): void {
	for (let j = 0; j < c.units.length; j++) {
		if (j >= k && j <= doneIdx) continue;
		if (!nested && j > k) break;
		const u = c.units[j] as Unit;
		const text = judgedText(c, u);
		if (text === null) continue;
		const raws = u.words.map((w) => rawOf(c, w));
		const root = u.words[leadingAssignments(raws)];
		if (root !== undefined && (DIR_BUILTINS.has(root.cooked) || rawOf(c, root).includes("$")))
			throw new Refusal(PROBLEMS.globCd(root.cooked));
		if (!isReadOnlyCommand(text, c.opts.cwd)) throw new Refusal(PROBLEMS.globWrite(text));
	}
}

/** The matches of one loop word, as bash lists them, each checked as a literal word. */
function expandGlobWord(c: Cx, pattern: string, spaceOk: boolean): string[] {
	const slash = pattern.lastIndexOf("/");
	const dir = pattern.slice(0, slash + 1);
	const segment = pattern.slice(slash + 1);
	const dirPath = resolve(c.opts.cwd, dir === "" ? "." : dir);
	if ((c.opts.scratch !== undefined && isInsideScratch(dirPath, c.opts.scratch)) || isKeeperTempPath(dirPath))
		throw new Refusal(PROBLEMS.globScratch);
	const regexp = segmentRegExp(segment);
	if (regexp === null) throw new Refusal(PROBLEMS.globWord);
	if (segment.startsWith(".") && (regexp.test(".") || regexp.test(".."))) throw new Refusal(PROBLEMS.globWord);
	let names: string[];
	try {
		names = readdirSync(dirPath);
	} catch {
		names = [];
	}
	const matches = names
		.filter((name) => (!name.startsWith(".") || segment.startsWith(".")) && regexp.test(name))
		.map((name) => dir + name)
		.sort(byteOrder);
	if (matches.length === 0) throw new Refusal(PROBLEMS.globNone(pattern));
	const allowed = spaceOk ? /^[A-Za-z0-9_\-./+@: ]+$/ : /^[A-Za-z0-9_\-./+@:]+$/;
	for (const match of matches) {
		if (match.startsWith("-")) throw new Refusal(PROBLEMS.globDash(match));
		if (!allowed.test(match)) throw new Refusal(PROBLEMS.globChars(match));
	}
	return matches;
}

/** Split `do cmd` into a `do` marker and the first body unit. */
function splitDo(c: { text: string }, units: readonly Unit[]): Unit[] {
	const out: Unit[] = [];
	for (const u of units) {
		const w = u.words[0] as Word;
		if (rawOf(c, w) !== "do" || u.start !== w.start) {
			out.push(u);
			continue;
		}
		const rest = u.words.slice(1);
		const tokenStarts = [...rest.map((x) => x.start), ...u.redirs.map((r) => r.start)];
		if (tokenStarts.length === 0) {
			out.push({ ...u, doMarker: true, doBody: false });
			continue;
		}
		out.push({
			...u,
			words: [w],
			redirs: [],
			targets: [],
			end: w.end,
			sepOp: "do",
			sepStart: w.end,
			sepEnd: w.end,
			doMarker: true,
			doBody: true,
		});
		out.push({ ...u, words: rest, gap: "", start: Math.min(...tokenStarts) });
	}
	return out;
}

/** A unit (also behind `do`) that runs a python script file. */
function isFileRun(text: string, u: Unit): boolean {
	return fileRunAt(text, u.words[0]?.cooked === "do" ? u.words.slice(1) : u.words) !== undefined;
}

function isConstruct(c: { text: string }, u: Unit): boolean {
	if (u.words.length === 0) return false;
	if (isFileRun(c.text, u)) return true;
	if (rawOf(c, u.words[0] as Word) === "for") return true;
	if (u.redirs.some((r) => r.kind === "in")) return true;
	return u.words.every((w) => ASSIGN_WORD.test(rawOf(c, w)));
}

/** Checks of the expanded text `P`, on its own lexing. */
/** `text` without its output redirects, for the tokenizer check of a hazard-only expansion. */
function withoutRedirects(text: string, units: readonly Unit[]): string {
	let out = text;
	for (const redirect of units
		.flatMap((u) => u.redirs)
		.filter((r) => r.kind === "out" && r.target !== undefined)
		.sort((a, b) => b.start - a.start)) {
		out = out.slice(0, redirect.start) + out.slice(redirect.end);
	}
	return out;
}

function checkExpanded(c: Cx, expanded: string, scratch: Scratch | undefined): void {
	if (expanded.length > MAX_COMMAND_LENGTH) throw new Refusal(PROBLEMS.tooLong);
	checkText(expanded);
	const lexed = lex(expanded, true) as Lexed;
	let assignWords = 0;
	for (const u of lexed.units) {
		const raws = u.words.map((w) => expanded.slice(w.start, w.end));
		const assigns = leadingAssignments(raws);
		assignWords += assigns;
		const root = u.words[assigns];
		if (root !== undefined) {
			const word = root.cooked;
			if (KEYWORDS.has(word)) throw new Refusal(PROBLEMS.keyword(word));
			if (ROOT_BUILTINS.has(word)) throw new Refusal(PROBLEMS.rootBuiltin(word));
			if (word === "printf" && u.words.slice(assigns + 1).some((w) => w.cooked.startsWith("-v"))) {
				throw new Refusal(PROBLEMS.printfV);
			}
		}
		for (const w of [...u.words, ...u.targets]) {
			for (const site of sitesIn(expanded, w)) {
				if (c.bound.has(site.name)) throw new Refusal(PROBLEMS.leftover(site.name));
			}
		}
	}
	if (assignWords !== c.assignWords) throw new Refusal(PROBLEMS.newAssignment);

	const tokens = tokenize(c.opts.hazard === true ? withoutRedirects(expanded, lexed.units) : expanded, scratch);
	if (tokens === null) throw new Refusal(PROBLEMS.notParsed(expanded));
	if (tokens.length !== lexed.units.length) throw new Refusal(PROBLEMS.mismatch);
	tokens.forEach((segment, n) => {
		const mine = (lexed.units[n] as Unit).words.map((w) => w.cooked);
		if (segment.argv.length !== mine.length || segment.argv.some((arg, m) => arg !== mine[m])) {
			throw new Refusal(PROBLEMS.mismatch);
		}
	});
}

// ---------------------------------------------------------------------------
// Static python
// ---------------------------------------------------------------------------

interface PySegment {
	/** The head word (`python3`, an interpreter path or `cat`) of the unit. */
	start: number;
	/** The end of the `-c` script's closing quote, or of the heredoc delimiter line. */
	end: number;
	script: string;
	/** Text kept after the effect program: the rest of the first heredoc line (empty for `-c`, whose tail stays in the text after `end`). */
	tail: string;
	/** The interpreter word when it is not plain `python3`. */
	interpreter?: string;
	/** A `-c` script after a pipe: stdin is data. */
	piped?: boolean;
	/** `cat > file <<'D'`: `script` is what it writes, and `tail` (with the redirect) stays in the text. */
	writes?: true;
}

/** Commands that stand for a script while loops and variables are expanded, so its arguments are literal when it is analyzed. */
const PLACE_RUN = "pk-python-";
const PLACE_WRITE = "pk-write-";
/** A python run of a script file, loosely: only then are `cat > file` heredocs read as scripts. */
const FILE_RUN = /(?:^|[\s;&|])(?:[A-Za-z0-9_.\/-]*\/)?python(?:3(?:\.[0-9]+)?)?(?:[ \t]+-[uBIEsSq]+)*[ \t]+[^\s<>|;&-]/;
const MAX_SCRIPT_BYTES = 256 * 1024;

const PY_SEPARATORS = " \t\n;&|";
/** `python3`, `python`, `python3.N`, or an absolute path ending in one of them. */
const PY_INTERPRETER = /^(?:python3?|python3\.[0-9]+|\/[A-Za-z0-9_./-]+\/python(?:3(?:\.[0-9]+)?)?)$/;
const PY_FLAG = /^-[uBIEsSq]+$/;
/** Characters that could move the start of a heredoc body or bind a redirect to python. */
const PY_TAIL_FORBIDDEN = /['"\\#$`<]/;
const PY_REDIRECTS = ["2>&1", "2>/dev/null"];
/** The only pipeline a piped `-c` script may print into: its effect program says nothing about what it prints. */
const PY_PIPED_ON = /^(?:\|[ \t]*(?:head|tail)(?:[ \t]+-(?:[nc][ \t]*)?[0-9]+)?[ \t]*)*(?=$|\n|;|&&|\|\|)/;
/** Output that would reach a command through a substitution or the end of a compound command. */
const PY_CAPTURED = /\$\(|`|[<>]\(|\b(?:done|fi|esac)\b[^;\n]*\|/;

function isInterpreterWord(word: string): boolean {
	return PY_INTERPRETER.test(word) && !word.split("/").includes("..");
}

/**
 * Bash goes on with a pipeline on the line after `|` or `|&`: where that operator ends when the newline at `at`
 * follows one, else `at`. A line that looks like a comment (an unquoted `#` starting a word) is not one.
 */
function pipeAbove(text: string, at: number): number {
	let k = at;
	while (k >= 0 && " \t\n".includes(text[k] as string)) k--;
	if (text[k] !== "|" && !(text[k] === "&" && text[k - 1] === "|")) return at;
	const line = text.slice(text.lastIndexOf("\n", k) + 1, k).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "q");
	return /(^|[\s;&|()])#/.test(line) ? at : k;
}

/**
 * Where a `python3` (or `cat`) word at `i` stands: true when it starts a command, false when it is not ours, a Refusal when
 * python is piped. `data` is for a script given by `-c`: a `|` before it only feeds it data, and gives "piped".
 */
function pythonStartsUnit(text: string, i: number, head: "python" | "cat", data = false): boolean | "piped" {
	let j = i - 1;
	while (j >= 0 && (text[j] === " " || text[j] === "\t")) j--;
	if (head === "python" && text[j] === "\n") j = pipeAbove(text, j);
	const prev = j >= 0 ? (text[j] as string) : "";
	const before = j >= 1 ? (text[j - 1] as string) : "";
	if (prev === "" || prev === "\n") return true;
	if (prev === ";") return before !== ";" && before !== "&";
	if (prev === "&") {
		if (before === "|") {
			if (head === "cat") return false;
			throw new Refusal(PROBLEMS.pyPipe);
		}
		return before !== ">" && before !== "<";
	}
	if (prev === "|") {
		if (before === "|") return true;
		if (head === "cat") return false;
		if (data) return "piped";
		throw new Refusal(PROBLEMS.pyPipe);
	}
	let s = j;
	while (s >= 0 && !PY_SEPARATORS.includes(text[s] as string)) s--;
	if (text.slice(s + 1, j + 1) !== "do") return false;
	let k = s;
	while (k >= 0 && (text[k] === " " || text[k] === "\t")) k--;
	return k < 0 || text[k] === "\n" || text[k] === ";" || text[k] === "&";
}

/** The word at `k` (after blanks), ending at a blank or newline. */
function pyWordAt(text: string, k: number): { word: string; start: number; end: number } {
	let s = k;
	while (s < text.length && (text[s] === " " || text[s] === "\t")) s++;
	let e = s;
	while (e < text.length && !" \t\n".includes(text[e] as string)) e++;
	return { word: text.slice(s, e), start: s, end: e };
}

/** Is `text[k..]` the redirect word `word`, ended by a blank, newline, control character or the end? */
function redirectAt(text: string, k: number, word: string): boolean {
	if (!text.startsWith(word, k)) return false;
	const next = text[k + word.length];
	return next === undefined || " \t\n;&|".includes(next);
}

/**
 * The first line of a heredoc after the operator (or after the interpreter): `2>&1` and `2>/dev/null`, then `|`, `&&`, `||`
 * or `;` and plain words. No quote, backslash, `#`, `$`, backtick or `<` anywhere, so the body starts at the next newline.
 */
function checkPyTail(line: string): void {
	let k = 0;
	for (;;) {
		while (k < line.length && (line[k] === " " || line[k] === "\t")) k++;
		const redirect = PY_REDIRECTS.find((r) => redirectAt(line, k, r));
		if (redirect === undefined) break;
		k += redirect.length;
	}
	if (k >= line.length) return;
	const two = line.slice(k, k + 2);
	let rest: number;
	if (two === "|&") throw new Refusal(PROBLEMS.pyPipe);
	if (two === "&&" || two === "||") rest = k + 2;
	else if (line[k] === "&") throw new Refusal(PROBLEMS.pyBackground);
	else if (line[k] === "|") rest = k + 1;
	else if (line[k] === ";" && !";&|".includes(line[k + 1] ?? " ")) rest = k + 1;
	else throw new Refusal(PROBLEMS.pyHeredocWords);
	if (PY_TAIL_FORBIDDEN.test(line.slice(rest))) throw new Refusal(PROBLEMS.pyHeredocWords);
}

interface HeredocOp {
	delim: string;
	/** Just after the closing quote. */
	end: number;
}

/** The `<<'D'`, `<< 'D'` or `<<"D"` operator at `p`; a Refusal for any other heredoc form. */
function parseHeredocOp(text: string, p: number): HeredocOp {
	let q = p + 2;
	while (text[q] === " " || text[q] === "\t") q++;
	const quote = text[q];
	const m = quote === "'" || quote === '"' ? /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(q + 1)) : null;
	if (m === null || text[q + 1 + m[0].length] !== quote) throw new Refusal(PROBLEMS.pyHeredoc);
	const end = q + 2 + m[0].length;
	if (end < text.length && !" \t\n|;&>".includes(text[end] as string)) throw new Refusal(PROBLEMS.pyHeredoc);
	return { delim: m[0], end };
}

/** The body of a heredoc whose first line ends at `eol`, and where its delimiter line ends. */
function findHeredocBody(text: string, eol: number, delim: string): { script: string; end: number } {
	if (eol < 0) throw new Refusal(PROBLEMS.pyHeredocOpen);
	const n = text.length;
	const bodyStart = eol + 1;
	for (let pos = bodyStart; pos <= n; ) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl < 0 ? n : nl;
		if (text.slice(pos, lineEnd) === delim) return { script: text.slice(bodyStart, pos), end: lineEnd };
		if (nl < 0) break;
		pos = nl + 1;
	}
	throw new Refusal(PROBLEMS.pyHeredocOpen);
}

interface PyArgs {
	/** `c` for `-c`, else the script comes from stdin. */
	form: "c" | "stdin";
	/** After the flags (and `-`, or `-c`), where the heredoc operator, the script quote or the tail may start. */
	end: number;
}

/** The flags after an interpreter word ending at `k`: `-uB...`, then `-c`, or an optional `-`. */
function parsePyArgs(text: string, k: number): PyArgs {
	for (;;) {
		const w = pyWordAt(text, k);
		if (PY_FLAG.test(w.word)) {
			k = w.end;
			continue;
		}
		if (w.word === "-c") return { form: "c", end: w.end };
		if (w.word === "-") return { form: "stdin", end: w.end };
		return { form: "stdin", end: k };
	}
}

/** `cat <<'D' | python3 [flags] [-] [tail]` at `i`; null when it is not exactly that. */
function catSegmentAt(text: string, i: number): PySegment | null {
	if (!pythonStartsUnit(text, i, "cat")) return null;
	let p = i + 3;
	if (text[p] !== " " && text[p] !== "\t") return null;
	while (text[p] === " " || text[p] === "\t") p++;
	if (!text.startsWith("<<", p)) return null;
	let op: HeredocOp;
	try {
		op = parseHeredocOp(text, p);
	} catch (error) {
		if (error instanceof Refusal) return null;
		throw error;
	}
	const pipe = /^[ \t]*\|[ \t]+/.exec(text.slice(op.end));
	if (pipe === null) return null;
	const w = pyWordAt(text, op.end + pipe[0].length);
	if (!isInterpreterWord(w.word)) return null;
	const args = parsePyArgs(text, w.end);
	if (args.form === "c") return null;
	const eol = text.indexOf("\n", args.end);
	const tail = text.slice(args.end, eol < 0 ? text.length : eol);
	try {
		checkPyTail(tail);
	} catch (error) {
		if (error instanceof Refusal && error.message === PROBLEMS.pyHeredocWords) return null;
		throw error;
	}
	const body = findHeredocBody(text, eol, op.delim);
	return { start: i, end: body.end, script: body.script, tail, ...(w.word === "python3" ? {} : { interpreter: w.word }) };
}

/**
 * The closing quote of a double-quoted script starting after `open`, when bash passes every byte on unchanged:
 * no `$`, no backtick, and no backslash before a character it rewrites (`\\`, `"`, `$`, backtick, newline).
 */
function closeDoubleQuoted(text: string, open: number): number {
	for (let j = open + 1; j < text.length; j++) {
		const ch = text[j] as string;
		if (ch === '"') return j;
		if (ch === "$" || ch === "`" || (ch === "\\" && '\\"$`\n'.includes(text[j + 1] ?? "\\"))) throw new Refusal(PROBLEMS.pyDouble);
	}
	throw new Refusal(PROBLEMS.quote);
}

/** The segment `python3 ...` at `i` when it is one of the supported forms; null when it is some other python call. */
function pythonSegmentAt(text: string, i: number, word: string): PySegment | null {
	const n = text.length;
	const interpreter = word === "python3" ? {} : { interpreter: word };
	const args = parsePyArgs(text, i + word.length);
	const starts = pythonStartsUnit(
		text,
		i,
		"python",
		args.form === "c" && /^[ \t]+['"]/.test(text.slice(args.end)) && !text.slice(0, i).includes("<<"),
	);
	if (starts === false) return null;
	if (args.form === "c") {
		const after = text.slice(args.end);
		const quoted = /^[ \t]+['"]/.exec(after);
		if (quoted === null) return null;
		const open = args.end + quoted[0].length - 1;
		const close = text[open] === "'" ? text.indexOf("'", open + 1) : closeDoubleQuoted(text, open);
		if (close < 0) throw new Refusal(PROBLEMS.quote);
		let k = close + 1;
		for (;;) {
			while (k < n && (text[k] === " " || text[k] === "\t")) k++;
			const redirect = PY_REDIRECTS.find((r) => redirectAt(text, k, r));
			if (redirect === undefined) break;
			k += redirect.length;
		}
		const next = k < n ? (text[k] as string) : "";
		const two = text.slice(k, k + 2);
		if (next === "&" && two !== "&&") throw new Refusal(PROBLEMS.pyBackground);
		// the arguments are read once loops and variables are expanded (placePython)
		if (
			next === "<" ||
			next === ">" ||
			next === "#" ||
			next === "(" ||
			next === ")" ||
			(next === ";" && ";&|".includes(text[k + 1] ?? " ")) ||
			(next === "|" && text[k + 1] === "&")
		)
			throw new Refusal(PROBLEMS.pyArgv);
		if (k === close + 1 && next !== "" && !"\n;&|".includes(next)) throw new Refusal(PROBLEMS.pyArgv);
		if (starts === "piped" && (!PY_PIPED_ON.test(text.slice(k)) || PY_CAPTURED.test(text))) throw new Refusal(PROBLEMS.pyPipe);
		return {
			start: i,
			end: close + 1,
			script: text.slice(open + 1, close),
			tail: "",
			...interpreter,
			...(starts === "piped" ? { piped: true } : {}),
		};
	}
	let p = args.end;
	while (p < n && (text[p] === " " || text[p] === "\t")) p++;
	if (!text.startsWith("<<", p)) return null;
	const op = parseHeredocOp(text, p);
	const nl = text.indexOf("\n", op.end);
	const tail = text.slice(op.end, nl < 0 ? n : nl);
	checkPyTail(tail);
	const body = findHeredocBody(text, nl, op.delim);
	return { start: i, end: body.end, script: body.script, tail, ...interpreter };
}

/** `cat > file <<'D'` or `cat <<'D' > file` at `i`; null for anything else. */
function writeSegmentAt(text: string, i: number): PySegment | null {
	if (!pythonStartsUnit(text, i, "cat")) return null;
	const path = String.raw`(?:'[^'\n]*'|"[^"\n\`\\]*"|[^\s;&|<>()'"\`\\])+`;
	const before = new RegExp(`^cat[ \\t]+(>[ \\t]*${path})[ \\t]*(?=<<)`).exec(text.slice(i));
	const opAt = before !== null ? i + before[0].length : i + (/^cat[ \t]+(?=<<)/.exec(text.slice(i))?.[0].length ?? 0);
	if (opAt === i) return null;
	let op: HeredocOp;
	try {
		op = parseHeredocOp(text, opAt);
	} catch (error) {
		if (error instanceof Refusal) return null;
		throw error;
	}
	const eol = text.indexOf("\n", op.end);
	if (eol < 0) return null;
	const line = text.slice(op.end, eol);
	const after = before === null ? new RegExp(`^[ \\t]*(>[ \\t]*${path})`).exec(line) : null;
	const redirect = before?.[1] ?? after?.[1];
	if (redirect === undefined || redirect.startsWith(">>") || redirect.startsWith(">&")) return null;
	const rest = line.slice(after?.[0].length ?? 0);
	// the rest of the line runs after the write: nothing, or a list operator and plain words
	if (!/^[ \t]*(?:(?:&&|;)[^'"\\#$\`<|]*)?$/.test(rest)) return null;
	const body = findHeredocBody(text, eol, op.delim);
	return { start: i, end: body.end, script: body.script, tail: ` ${redirect}${rest}`, writes: true };
}

/** The supported python segments of `text`, found with a quote-aware scan. Anything the scan misses stays in the text and meets the other checks. */
function scanPython(text: string): PySegment[] {
	const found: PySegment[] = [];
	const n = text.length;
	const fileRun = FILE_RUN.test(text);
	let i = 0;
	while (i < n) {
		const ch = text[i] as string;
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === "'") {
			const j = text.indexOf("'", i + 1);
			if (j < 0) break;
			i = j + 1;
			continue;
		}
		if (ch === '"') {
			let j = i + 1;
			while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
			i = j + 1;
			continue;
		}
		const atWord = i === 0 || PY_SEPARATORS.includes(text[i - 1] as string);
		if (ch === "#" && atWord) {
			while (i < n && text[i] !== "\n") i++;
			continue;
		}
		if (atWord && (ch === "p" || ch === "/")) {
			const word = pyWordAt(text, i).word;
			if (isInterpreterWord(word)) {
				const seg = pythonSegmentAt(text, i, word);
				if (seg !== null) {
					found.push(seg);
					i = seg.end;
					continue;
				}
			}
		} else if (atWord && ch === "c" && text.startsWith("cat", i)) {
			const seg = catSegmentAt(text, i) ?? (fileRun ? writeSegmentAt(text, i) : null);
			if (seg !== null) {
				found.push(seg);
				i = seg.end;
				continue;
			}
		}
		i++;
	}
	return found;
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

interface PyExpansion {
	text: string;
	/** Where each effect program starts in `text`. */
	starts: number[];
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
function withPlaces(command: string, segments: readonly PySegment[]): string {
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
	if (st.size > MAX_SCRIPT_BYTES) return refuse(`larger than ${MAX_SCRIPT_BYTES / 1024} KB`);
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

/**
 * Replace every python run in the expanded `text` (a placeholder, or a script file) by its effect program. One that
 * cannot be analyzed refuses the whole command.
 */
function placePython(text: string, segments: readonly PySegment[], options: ExpandOptions, modules: Set<string>): string {
	const { units } = lex(text, true) as Lexed;
	const rawOfWord = (w: Word | undefined): string => (w === undefined ? "" : text.slice(w.start, w.end));
	const segmentOf = (u: Unit, place: string): PySegment | undefined => {
		const raw = rawOfWord(u.words[0]);
		return raw.startsWith(place) ? segments[Number(raw.slice(place.length))] : undefined;
	};
	const runs = units.map((u) => segmentOf(u, PLACE_RUN) !== undefined || fileRunAt(text, u.words) !== undefined);
	const writes = units.map((u) => segmentOf(u, PLACE_WRITE) !== undefined);
	if (!runs.includes(true) && !writes.includes(true)) return text;
	/** Some other command of the line may put a file where python looks for modules. */
	const othersWrite =
		units.some(
			(u, k) =>
				!runs[k] &&
				!writes[k] &&
				!DIR_BUILTINS.has(u.words[0]?.cooked ?? "") &&
				!isReadOnlyCommand(text.slice(u.start, u.end), options.cwd),
		) || units.some((u) => u.sepOp === "&");
	const created = new Map<string, string>();
	let loose = 0;
	let wrote = false;
	let out = "";
	let at = 0;
	// what the shell runs before a script, with each earlier script as a command that does nothing
	let before = "";
	for (const [k, u] of units.entries()) {
		if (!runs[k] && !writes[k]) continue;
		before += text.slice(at, u.start);
		out += text.slice(at, u.start);
		at = u.end;
		const dir = pythonRunDir(before, options);
		if (writes[k]) {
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
			created.set(resolve(dir, path), (segmentOf(u, PLACE_WRITE) as PySegment).script);
			const target = resolve(dir, path);
			if (!PY_PATH.test(target) || target.includes("'")) throw new Refusal(PROBLEMS.pyPath(target));
			out += `true > '${target}'`;
			before += "true";
			continue;
		}
		const segment = segmentOf(u, PLACE_RUN);
		const fileAt = segment === undefined ? (fileRunAt(text, u.words) as number) : 0;
		const argv = u.words.slice(segment === undefined ? fileAt : 1).map((w) => literalWord(text, w));
		if (argv.some((word) => word === undefined)) throw new Refusal(PROBLEMS.pyArgv);
		if (u.redirs.some((r) => r.kind === "in" || (r.kind === "out" && r.target?.cooked !== "/dev/null"))) throw new Refusal(PROBLEMS.pyArgv);
		if (u.sepOp === "&") throw new Refusal(PROBLEMS.pyBackground);
		// what the script prints would name files nobody has judged
		for (let j = k; units[j]?.sepOp === "|"; j++)
			if (units[j + 1]?.words.some((w) => basename(w.cooked) === "xargs")) throw new Refusal(PROBLEMS.pyXargs);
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
		const made = segment === undefined ? created.get(file) : undefined;
		// another spelling of a file this line writes would read what is on disk now
		if (segment === undefined && made === undefined && created.size > 0) throw new Refusal(PROBLEMS.pyOther);
		const script = segment?.script ?? made ?? fromFile(() => readScript(file));
		const moduleDir = segment !== undefined ? dir : made !== undefined ? dirname(file) : realpathSync(dirname(file));
		// the project's own inline runs keep their rule: nothing is written there unasked but by calls that asked
		const strict = segment === undefined || isKeeperTempPath(moduleDir) || !isProjectDir(moduleDir, options.cwd);
		if (strict && (othersWrite || wrote)) throw new Refusal(PROBLEMS.pyOther);
		if (strict && isBusy(moduleDir, options.busyDirs)) throw new Refusal(PROBLEMS.pyBusy);
		const interpreter = segment === undefined ? (u.words[0] as Word).cooked : segment.interpreter;
		const verdict = analyzePythonScript(script, {
			runDir: dir,
			sessionDir: options.cwd,
			moduleDir,
			// every part of every path: a link may lead it into the module directory
			created: [...created.keys()].flatMap((path) => path.split("/")).filter((part) => part !== ""),
			argv: segment === undefined ? (argv as string[]) : ["-c", ...(argv as string[])],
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
		if (strict) {
			loose++;
			modules.add(moduleDir);
		}
		wrote ||= verdict.effects.writes.length > 0;
		// the script file is read too, so a secret or an outside one is judged
		const effects =
			segment === undefined && made === undefined ? { ...verdict.effects, reads: [name, ...verdict.effects.reads] } : verdict.effects;
		const redirects = u.redirs.map((r) => ` ${text.slice(r.start, r.end)}`).join("");
		out += effectProgram(dir === options.cwd ? effects : effectsIn(effects, dir), dir) + redirects;
		before += "true";
	}
	// a later python that writes may still run beside an earlier one in a pipe
	if (wrote && loose > 0 && runs.filter(Boolean).length > 1) throw new Refusal(PROBLEMS.pyOther);
	return out + text.slice(at);
}

/** The operands of a command: its words without the head and the flags (everything after `--` is an operand). */
function operandsOf(args: readonly string[]): string[] {
	const end = args.indexOf("--");
	const before = end < 0 ? args : args.slice(0, end);
	return [...before.filter((a) => a === "-" || !a.startsWith("-")), ...(end < 0 ? [] : args.slice(end + 1))];
}

/** The value of an option given as `-C dir`, `-Cdir`, `--directory dir` or `--directory=dir`. */
function optionValue(args: readonly string[], short: string, long?: string): string | undefined {
	for (const [k, a] of args.entries()) {
		if (a === "--") return undefined;
		if (long !== undefined && a === long) return args[k + 1];
		if (long !== undefined && a.startsWith(`${long}=`)) return a.slice(long.length + 1);
		// `-t dir`, `-tdir`, or the letter at the end of a bundle (`-rt dir`)
		if (a.startsWith("-") && !a.startsWith("--")) {
			const at = a.indexOf(short, 1);
			if (at > 0) return a.slice(at + 1) || args[k + 1];
		}
	}
	return undefined;
}

/** Where `cp`, `mv`, `ln` and `install` put things: `-t`'s directory, else the last operand. */
function copyDestination(args: readonly string[]): string | undefined {
	const given = optionValue(args, "t", "--target-directory");
	const operands = operandsOf(args);
	return given ?? (operands.length > 1 ? operands.at(-1) : undefined);
}

/** git global options that take the next word as their value. */
const GIT_GLOBAL_VALUES = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/** `git clone` options that take the next word as their value. */
const GIT_CLONE_VALUES = new Set([
	"--depth",
	"-b",
	"--branch",
	"-j",
	"--jobs",
	"--filter",
	"-o",
	"--origin",
	"-c",
	"--config",
	"--template",
	"-u",
	"--upload-pack",
	"--reference",
	"--reference-if-able",
	"--separate-git-dir",
	"--shallow-since",
	"--shallow-exclude",
	"--server-option",
	"--bundle-uri",
	"--ref-format",
]);

/** Where `git [-C dir] clone [options] <url> [dest]` writes, or undefined when it is not a clone. */
function cloneDestination(args: readonly string[]): string | undefined {
	let k = 0;
	let base = "";
	for (; k < args.length && args[k]?.startsWith("-"); k++) {
		const option = args[k] as string;
		if (!GIT_GLOBAL_VALUES.has(option)) continue;
		const value = args[++k] ?? "";
		if (option === "-C") base = value.startsWith("/") || base === "" ? value : `${base}/${value}`;
	}
	if (args[k] !== "clone") return undefined;
	const operands: string[] = [];
	for (k++; k < args.length; k++) {
		const a = args[k] as string;
		if (a === "--") {
			operands.push(...args.slice(k + 1));
			break;
		}
		if (!a.startsWith("-")) operands.push(a);
		else if (GIT_CLONE_VALUES.has(a)) k++;
	}
	const [url, given] = operands;
	const dest = given ?? (url === undefined ? undefined : basename(url).replace(/\.git$/, ""));
	if (dest === undefined) return undefined;
	return base === "" || dest.startsWith("/") ? dest : `${base}/${dest}`;
}

/** Where a command can leave a symlink behind: moves, links, link-keeping copies, clones, and unpacked or synced trees. */
function linkDestination(name: string, args: readonly string[]): string | undefined {
	const operands = operandsOf(args);
	if (name === "ln") return copyDestination(args) ?? (operands[0] === undefined ? undefined : basename(operands[0]));
	if (name === "mv") return copyDestination(args);
	if (name === "git") return cloneDestination(args);
	if (name === "tar" || name === "bsdtar") {
		const extracts = args.some(
			(a, k) => a === "--extract" || a === "--get" || (!a.startsWith("--") && (k === 0 || a.startsWith("-")) && a.includes("x")),
		);
		return extracts ? (optionValue(args, "C", "--directory") ?? ".") : undefined;
	}
	if (name === "unzip") return optionValue(args, "d") ?? ".";
	if (name === "rsync") return operands.length > 1 ? operands.at(-1) : undefined;
	if (name === "cpio") return optionValue(args, "D", "--directory") ?? ".";
	if (name === "7z" || name === "7za") return args[0] === "x" || args[0] === "e" ? (optionValue(args.slice(1), "o") ?? ".") : undefined;
	if (name !== "cp") return undefined;
	const has = (short: RegExp, long: readonly string[]): boolean =>
		args.some((a) => (a.startsWith("--") ? long.includes(a) : a.startsWith("-") && short.test(a.slice(1))));
	if (has(/L/, ["--dereference"]) || !has(/[adPrRsl]/, ["--archive", "--no-dereference", "--recursive", "--symbolic-link", "--link"]))
		return undefined;
	return copyDestination(args);
}

/**
 * The paths a copy into `dest` can leave links at: `<dest>/<source name>` for each source of a `cp`, `mv` or `ln`
 * into an existing directory (or written with a trailing `/`), else `dest` itself.
 */
function linkNames(name: string, args: readonly string[], dir: string, dest: string): string[] {
	if (name !== "cp" && name !== "mv" && name !== "ln") return [dest];
	const end = args.indexOf("--");
	if ((end < 0 ? args : args.slice(0, end)).some((a) => a === "--no-target-directory" || /^-[A-Za-z]*T/.test(a))) return [dest];
	const given = copyDestination(args);
	let intoDirectory = given?.endsWith("/") === true || optionValue(args, "t", "--target-directory") !== undefined;
	try {
		intoDirectory ||= statSync(dest).isDirectory();
	} catch {
		// not there yet
	}
	if (!intoDirectory) return [dest];
	const sources = operandsOf(args).filter((word) => word !== given);
	return sources.length === 0 ? [dest] : sources.map((source) => resolve(dest, /[*?[]/.test(source) ? "." : basename(source)));
}

/** The operands a command writes. */
function writtenOperands(name: string, args: readonly string[]): string[] {
	const operands = operandsOf(args);
	if (["tee", "touch", "mkdir", "rm", "rmdir", "truncate", "mv"].includes(name)) return operands;
	if (["cp", "ln", "install"].includes(name)) return [copyDestination(args) ?? operands.at(-1)].filter((w) => w !== undefined);
	if (name === "git") return [cloneDestination(args)].filter((w) => w !== undefined);
	if (name === "dd") return args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
	if (name === "rsync") return operands.slice(-1);
	if (name === "sed" && args.some((a) => a.startsWith("-i") || a.startsWith("--in-place"))) return operands;
	const output = optionValue(args, "o", "--output");
	return output === undefined ? [] : [output];
}

/**
 * True when the command may leave a symlink in the scratch dir and then writes at or under it (or `cd`s there):
 * the link does not exist while the command is checked, so the later target cannot be judged. Calls that run in
 * parallel with this one are not seen: only a sandbox could close that.
 */
export function writesThroughNewLink(command: string, cwd: string, scratch: Scratch): boolean {
	let dir = cwd;
	const links: string[] = [];
	// every directory the word passes through, as written: `link/../x` goes through the link too
	const underLink = (word: string): boolean => {
		const parts: string[] = [];
		for (const part of (word.startsWith("/") ? word : `${dir}/${word}`).split("/")) {
			if (part === "" || part === ".") continue;
			if (part === "..") parts.pop();
			else if (links.includes(`/${[...parts, part].join("/")}`)) return true;
			else parts.push(part);
		}
		return false;
	};
	// links made in a nested script stay; a `cd` in it does not
	const walk = (script: string, depth: number): boolean => {
		const lexed = lex(maskScratchHeredocs(script, scratch), false);
		if (lexed === null) return false;
		for (const unit of lexed.units) {
			let words = unit.words.map((w) => w.cooked);
			while (words.length > 0 && (words[0] === "do" || words[0] === "then" || ASSIGN_WORD.test(words[0] as string))) words = words.slice(1);
			words = launchedCommand(words);
			const [head = "", ...args] = words;
			const name = basename(head);
			const targets = unit.redirs.flatMap((r) => (r.kind === "out" && r.target !== undefined ? [r.target.cooked] : []));
			// redirects open before the command runs, `cd` included
			if (targets.some(underLink)) return true;
			if (name === "cd" || name === "pushd") {
				const to = operandsOf(args)[0];
				if (to !== undefined && underLink(to)) return true;
				if (to !== undefined) dir = resolve(dir, to);
				continue;
			}
			if (writtenOperands(name, args).some(underLink)) return true;
			if (depth < 4) {
				const back = dir;
				if (nestedScripts(words).some((inner) => walk(inner, depth + 1))) return true;
				dir = back;
			}
			const dest = linkDestination(name, args);
			if (dest === undefined) continue;
			// unpacking or syncing into a link writes through it
			if (underLink(dest)) return true;
			for (const path of linkNames(name, args, dir, resolve(dir, dest))) if (isInsideScratch(path, scratch)) links.push(path);
		}
		return false;
	};
	return walk(command, 0);
}

/** A loop may run python again after a later `cd`: then no directory change is allowed anywhere. */
function checkLoopDir(lexed: Lexed): void {
	if (!lexed.units.some((u) => u.words[0]?.cooked === "for")) return;
	for (const u of lexed.units) {
		const word = u.words.find((w) => DIR_BUILTINS.has(w.cooked));
		if (word !== undefined) throw new Refusal(PROBLEMS.pyDir(word.cooked));
	}
}

function expandStrict(source: string, segments: readonly PySegment[], options: ExpandOptions, modules: Set<string>): string {
	const command = withPlaces(source, segments);
	for (const key of ["IFS", "BASH_ENV", "ENV"]) {
		if (hasOwn(options.env, key)) throw new Refusal(PROBLEMS.envVar(key));
	}
	checkText(command);
	const lexed = lex(command, true) as Lexed;
	if (segments.length > 0 || lexed.units.some((u) => isFileRun(command, u))) checkLoopDir(lexed);

	// Today's tokenizer must see the same simple commands the expander sees.
	const original = tokenize(command, options.scratch);
	if (original !== null) {
		const same =
			original.length === lexed.units.length &&
			original.every((segment, n) => {
				const mine = (lexed.units[n] as Unit).words.map((w) => w.cooked);
				return segment.argv.length === mine.length && segment.argv.every((arg, m) => arg === mine[m]);
			});
		if (!same) throw new Refusal(PROBLEMS.mismatch);
	}

	const units = splitDo({ text: command }, lexed.units);
	const bound = new Set<string>();
	const c: Cx = { text: command, opts: options, units, bound, env: options.env, bodies: 0, assignWords: 0, everBound: new Set() };
	for (const u of units) {
		const raws = u.words.map((w) => rawOf(c, w));
		for (const raw of raws.slice(0, leadingAssignments(raws))) {
			bound.add((ASSIGN_WORD.exec(raw) as RegExpExecArray)[1] ?? "");
		}
		if (raws[0] === "for" && u.words[1] !== undefined) bound.add(u.words[1].cooked);
	}

	const body = renderSeq(c, 0, units.length, new Map(), { body: false, noCd: false }, "", undefined, false);
	const expanded = placePython(body + lexed.trailing, segments, options, modules);
	checkExpanded(c, expanded, options.scratch);
	return expanded;
}

/**
 * Expand top-level literal assignments and `for` loops of `command` into the
 * text the rules should judge. See the file header and plan D3.
 */
export function expandCommand(command: string, options: ExpandOptions): Program {
	let segments: PySegment[] = [];
	let hasConstruct = false;
	try {
		segments = scanPython(command);
		const probe = lex(command, false);
		hasConstruct = segments.length > 0 || (probe !== null && probe.units.some((u) => isConstruct({ text: command }, u)));
	} catch (error) {
		if (error instanceof Refusal) return { text: command, changed: false, problem: error.message };
		hasConstruct = false;
	}
	if (!hasConstruct) return { text: command, changed: false };
	try {
		const modules = new Set<string>();
		const text = expandStrict(command, segments, options, modules);
		return { text, changed: text !== command, ...(modules.size > 0 ? { modules: [...modules] } : {}) };
	} catch (error) {
		const problem = error instanceof Refusal ? error.message : PROBLEMS.internal;
		return { text: command, changed: false, problem };
	}
}
