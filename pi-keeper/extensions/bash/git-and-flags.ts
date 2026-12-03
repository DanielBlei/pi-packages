/** What makes a git command or a flag write or run something. */

import { CHECKSUM_COMMANDS, PROGRAM_FLAGS, WRITE_FLAGS, type FlagSpec } from "../modes/write-flags.ts";

// ---------------------------------------------------------------------------
// Read-only detection
// ---------------------------------------------------------------------------

/** The first arg that makes `root` write, execute, or hang (WRITE_FLAGS). */
export function writeFlag(root: string, args: string[], table: Record<string, FlagSpec> = WRITE_FLAGS): string | undefined {
	const spec = Object.hasOwn(table, root) ? table[root] : undefined;
	if (spec === undefined) return undefined;
	return args.find((a) => {
		if (spec.exact?.includes(a)) return true;
		if (spec.longs !== undefined && a.startsWith("--") && a.length > 2) {
			const name = a.split("=")[0];
			// getopt accepts any unambiguous abbreviation: fail closed on every prefix
			if (spec.longs.some((l) => l.startsWith(name))) return true;
		}
		if (spec.prefixes?.some((p) => a.startsWith(p))) return true;
		if (spec.shortLetters !== undefined && /^-[^-]/.test(a)) {
			return [...a.slice(1)].some((c) => spec.shortLetters?.includes(c));
		}
		return false;
	});
}

/** The first exec-capable flag of a non-read-only command (PROGRAM_FLAGS); old-style `tar xIf prog` counts. */
export function execFlag(name: string, args: string[]): string | undefined {
	const old = name === "tar" && /^[A-Za-z]+$/.test(args[0] ?? "") ? [`-${args[0]}`, ...args.slice(1)] : args;
	return writeFlag(name, old, PROGRAM_FLAGS);
}

// --- sed analyzer -----------------------------------------------------------

/** Short sed flags that cannot write or run anything. */
const SED_SHORT_SAFE = "nErsuz";

const SED_LONG_SAFE = new Set([
	"--quiet",
	"--silent",
	"--regexp-extended",
	"--posix",
	"--debug",
	"--follow-symlinks",
	"--separate",
	"--unbuffered",
	"--null-data",
]);

const SED_UNSAFE_SCRIPT = "`sed` script uses `e`/`r` or can't be checked";

/**
 * Index after the delimited part starting at `i` (just past the opening
 * delimiter), honouring backslash escapes; undefined when unterminated or a
 * raw newline appears (an escaped one is fine). Like GNU's match_slash, brackets
 * get no special treatment.
 */
function sedPart(script: string, i: number, delim: string): number | undefined {
	for (; i < script.length; i++) {
		const ch = script[i];
		if (ch === "\\") i++;
		else if (ch === delim) return i + 1;
		else if (ch === "\n") return undefined;
	}
	return undefined;
}

/** A sed regex address `/re/` or `\cREc`, plus I/M flags; returns the index after it. */
function sedRegexAddr(script: string, i: number): number | undefined {
	let delim = "/";
	if (script[i] === "\\") {
		delim = script[i + 1] ?? "";
		i += 2;
	} else i++;
	if (!/^[^\w\s\\]$/.test(delim)) return undefined;
	let end = sedPart(script, i, delim);
	if (end === undefined) return undefined;
	while (script[end] === "I" || script[end] === "M") end++;
	return end;
}

/** One address (line number, `$`, `first~step`, regex); returns the index after it. */
function sedAddr(script: string, i: number): number | undefined {
	const num = /^\d+(~\d+)?/.exec(script.slice(i));
	if (num !== null) return i + num[0].length;
	if (script[i] === "$") return i + 1;
	if (script[i] === "/" || script[i] === "\\") return sedRegexAddr(script, i);
	return undefined;
}

/**
 * File name of a sed `w`/`W` command or `s///w` flag at `i`: the rest of the
 * line after optional blanks. undefined when empty (sed errors).
 */
function sedFileName(script: string, i: number): { name: string; end: number } | undefined {
	while (script[i] === " " || script[i] === "\t") i++;
	const nl = script.indexOf("\n", i);
	const end = nl === -1 ? script.length : nl;
	const name = script.slice(i, end);
	return name === "" ? undefined : { name, end };
}

/** awk implementations that take the same forms of a command-line program. */
export const AWK_COMMANDS = new Set(["awk", "gawk", "mawk", "nawk"]);

/**
 * Why an `awk` command line isn't read-only, or undefined when it is. Only a
 * command-line program is analysed: `-f`, `-i`/`--include` and `-l`/`--load`
 * name a program file, and any other flag is unknown, so all of those ask.
 * A file operand needs no analysis: the outside-read and secret rules judge
 * the paths of the whole command on their own.
 */
export function awkBlocker(args: string[], argGlobs: boolean[]): Blocker | undefined {
	const programs: string[] = [];
	let sourceNamed = false;
	let operandProgram = false;
	let positional = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (!positional && a !== "-" && a.startsWith("-")) {
			if (a === "--") {
				positional = true;
				continue;
			}
			const name = a.startsWith("--") ? a.split("=")[0] : a.slice(0, 2);
			// the option's value: attached (`-F,`, `--source=…`) or the next word
			const attached = a.slice(name.length).replace(/^=/, "");
			const take = (): string | undefined => (attached !== "" ? attached : args[++k]);
			switch (name) {
				case "-F":
				case "--field-separator":
				case "-v":
				case "--assign":
					if (take() === undefined) return plain(`\`awk ${name}\` is missing its value, which can't be checked`);
					continue;
				case "-e":
				case "--source": {
					const value = take();
					if (value === undefined) return plain(`\`awk ${name}\` is missing its program, which can't be checked`);
					programs.push(value);
					sourceNamed = true;
					continue;
				}
				case "-f":
				case "--file":
					return execBlock("`awk -f` runs a program file");
				case "-i":
				case "--include":
				case "-l":
				case "--load":
				case "-E":
					return execBlock(`\`awk ${name}\` loads a program file`);
				default:
					return plain(`\`awk ${a}\` isn't a flag that can be checked`);
			}
		}
		// an operand is the program unless `-e`/`-f` named one; then it is a file to read
		if (sourceNamed || operandProgram || a === "-") continue;
		if (argGlobs[k] === true) return execBlock(globReason("awk", a));
		programs.push(a);
		operandProgram = true;
	}
	if (programs.length === 0) return plain("`awk` without a program can't be checked");
	const problem = awkProgramProblem(programs.join("\n"));
	return problem === undefined ? undefined : execBlock(problem);
}

/**
 * Why an awk program isn't safe to run as a read-only command, or undefined
 * when it is. The raw text is checked for what always reaches outside the
 * pipeline (`system(`, `getline`, gawk's `@include`/`@load`); strings and
 * regex literals are then blanked out, so a pipe or a redirect shows up only
 * where it is code (`awk '$1 > 2'` is a comparison and stays read-only).
 */
function awkProgramProblem(program: string): string | undefined {
	if (/\bsystem\s*\(/.test(program)) return "`awk` program runs a command (`system`)";
	if (/\bgetline\b/.test(program)) return "`awk` program reads from a command or a file (`getline`)";
	if (/@(?:include|load)\b/.test(program)) return "`awk` program loads another program (`@include`/`@load`)";
	const code = awkCode(program);
	if (code === undefined) return "`awk` program has a `/` after `+` or `-` that could be a regex or a division";
	// a single `|` pipes into a command; `||` is a comparison
	if (/(^|[^|])\|([^|]|$)/.test(code)) return "`awk` program pipes into a command";
	if (/\bprintf?\b[^;{}]*>>?/.test(code)) return "`awk` program writes to a file";
	return undefined;
}

/**
 * The code of an awk program: string and regex literals, and `#` comments,
 * blanked out. A `/` starts a regex only where an expression starts; after a
 * word, a number or `)` it is a division and stays, so nothing can hide in
 * what this function removes.
 */
function awkCode(program: string): string | undefined {
	let out = "";
	let prev = "";
	let i = 0;
	while (i < program.length) {
		const ch = program[i];
		if (ch === "#") {
			while (i < program.length && program[i] !== "\n") i++;
			continue;
		}
		if (ch === '"') {
			i++;
			while (i < program.length && program[i] !== '"' && program[i] !== "\n") i += program[i] === "\\" ? 2 : 1;
			i++;
			out += '""';
			prev = '"';
			continue;
		}
		// `x++ / 2` and `x-- / 2`: postfix increment or decrement, a division
		if (ch === "/" && awkRegexStartsAfter(prev) && !/(\+\+|--)$/.test(out.trimEnd())) {
			// after a single `+` or `-` the slash may start a regex or divide: not read-only
			if (/[+-]$/.test(out.trimEnd())) return undefined;
			let j = i + 1;
			let closed = false;
			while (j < program.length && program[j] !== "\n") {
				if (program[j] === "\\") {
					j += 2;
					continue;
				}
				if (program[j] === "/") {
					closed = true;
					break;
				}
				j++;
			}
			if (closed) {
				i = j + 1;
				out += "//";
				prev = "/";
				continue;
			}
		}
		out += ch;
		if (!/\s/.test(ch)) prev = ch;
		i++;
	}
	return out;
}

/** True when the last code character lets a `/` start a regex rather than a division. */
function awkRegexStartsAfter(prev: string): boolean {
	return prev === "" || "({[;,:?=~!&|+-*%<>^".includes(prev);
}

/**
 * The files a sed script writes (`w`/`W` commands, `s///w`), or undefined
 * when some command isn't understood or can execute: optional address
 * (`N`, `$`, `N,M`, `/re/`, `\cREc`, `first~step`, `addr,+N`, `addr,~N`) and
 * `!`, then p P d D q Q = l n N g G h H x, `y`, `{…}`, `w`/`W file` or `s`
 * with flags from g p i I m M, digits and a final `w file`. Not `e r R`, not
 * `a i c`, labels, comments or `s///e`: unknown means unsafe.
 */
function sedScriptWrites(script: string): string[] | undefined {
	const writes: string[] = [];
	let i = 0;
	let depth = 0;
	const space = () => {
		while (script[i] === " " || script[i] === "\t") i++;
	};
	for (;;) {
		while (/[\s;]/.test(script[i] ?? "x")) i++;
		if (i >= script.length) return depth === 0 ? writes : undefined;
		if (script[i] === "}") {
			if (--depth < 0) return undefined;
			i++;
			continue;
		}
		const first = sedAddr(script, i);
		if (first !== undefined) {
			i = first;
			if (script[i] === ",") {
				i++;
				const plus = /^[+~]\d+/.exec(script.slice(i));
				const second = plus !== null ? i + plus[0].length : sedAddr(script, i);
				if (second === undefined) return undefined;
				i = second;
			}
		}
		space();
		if (script[i] === "!") {
			i++;
			space();
		}
		const cmd = script[i++];
		if (cmd === "{") {
			depth++;
			continue;
		}
		if (cmd === "s") {
			const delim = script[i++] ?? "";
			if (!/^[^\w\s\\]$/.test(delim)) return undefined;
			const regexEnd = sedPart(script, i, delim);
			const replEnd = regexEnd === undefined ? undefined : sedPart(script, regexEnd, delim);
			if (replEnd === undefined) return undefined;
			i = replEnd;
			while (/[gpiImM\d]/.test(script[i] ?? "")) i++;
			if (script[i] === "w") {
				const file = sedFileName(script, i + 1);
				if (file === undefined) return undefined;
				writes.push(file.name);
				i = file.end;
			}
		} else if (cmd === "w" || cmd === "W") {
			const file = sedFileName(script, i);
			if (file === undefined) return undefined;
			writes.push(file.name);
			i = file.end;
		} else if (cmd === "y") {
			const delim = script[i++] ?? "";
			if (!/^[^\w\s\\]$/.test(delim)) return undefined;
			const fromEnd = sedPart(script, i, delim);
			const toEnd = fromEnd === undefined ? undefined : sedPart(script, fromEnd, delim);
			if (toEnd === undefined) return undefined;
			i = toEnd;
		} else if (cmd === "q" || cmd === "Q" || cmd === "l") {
			space();
			while (/\d/.test(script[i] ?? "")) i++;
		} else if (cmd === undefined || !"pPdDnNgGhHx=".includes(cmd)) return undefined;
		space();
		// a command ends at ; newline } or the end of the script
		if (i < script.length && !";\n}".includes(script[i])) return undefined;
	}
}

/** `a`, `b`, `c` and `…` for a reason line. */
export function listTargets(words: readonly string[]): string {
	const shown = words.slice(0, 3).map((w) => `\`${shortWord(w)}\``);
	return shown.join(", ") + (words.length > 3 ? ", …" : "");
}

/** A path word cut for a reason line. */
export function shortWord(word: string): string {
	return word.length > 60 ? `${word.slice(0, 59)}…` : word;
}

/**
 * Why a `sed` invocation isn't read-only, or undefined when it can't write or
 * run anything: only the allowed flags (-n -E -r -s -u -z --posix --debug,
 * -e/--expression scripts) and a script sedScriptWrites accepts, with no
 * `w` file and no -i. `-i`/`w file` are write-effect blockers whose targets
 * are the file operands (-i only) and the `w` files; `-f`, `e`/`r`/… and
 * anything not understood are exec-effect (fail closed).
 */
export function sedBlocker(args: string[]): Blocker | undefined {
	const expressions: string[] = [];
	const operands: string[] = [];
	let inPlace = false;
	let positional = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (positional || a === "-" || !a.startsWith("-")) {
			operands.push(a);
			continue;
		}
		if (a === "--") {
			positional = true;
		} else if (a.startsWith("--")) {
			const name = a.split("=")[0];
			if (name === "--expression") {
				const value = a.includes("=") ? a.slice(name.length + 1) : args[++k];
				if (value === undefined) return execBlock(SED_UNSAFE_SCRIPT);
				expressions.push(value);
			} else if (name === "--file" || name.startsWith("--file")) {
				return execBlock("`sed -f` runs a script file");
			} else if (name.startsWith("--in-place")) {
				// a suffix with `/` or `*` can put the backup elsewhere
				if (/[/*]/.test(a.slice("--in-place".length))) return execBlock("`sed -i` suffix names another directory");
				inPlace = true;
			} else if (!SED_LONG_SAFE.has(a)) {
				return execBlock(`\`sed ${a}\` isn't a flag that can be checked`);
			}
		} else {
			// short cluster: safe letters, optionally ending in `e` (script follows); `i` takes the rest as the backup suffix
			for (let c = 1; c < a.length; c++) {
				const ch = a[c];
				if (ch === "i" || ch === "I") {
					if (/[/*]/.test(a.slice(c + 1))) return execBlock("`sed -i` suffix names another directory");
					inPlace = true;
					break;
				}
				if (ch === "f") return execBlock("`sed -f` runs a script file");
				if (ch === "e" && c === a.length - 1) {
					const value = args[++k];
					if (value === undefined) return execBlock(SED_UNSAFE_SCRIPT);
					expressions.push(value);
				} else if (!SED_SHORT_SAFE.includes(ch)) {
					return execBlock(`\`sed -${ch}\` isn't a flag that can be checked`);
				}
			}
		}
	}
	// -e fragments are joined with newlines, as sed does; without -e the first operand is the script
	const script = expressions.length > 0 ? expressions.join("\n") : operands.shift();
	const wrote = script === undefined ? undefined : sedScriptWrites(script);
	if (wrote === undefined) return execBlock(SED_UNSAFE_SCRIPT);
	if (!inPlace && wrote.length === 0) return undefined;
	const words = [...(inPlace ? operands : []), ...wrote];
	const label = inPlace ? "sed -i" : "sed";
	const reason =
		words.length === 0 ? "`sed -i` edits files in place" : `\`${label}\` ${inPlace ? "edits" : "writes"} ${listTargets(words)}`;
	return writeBlock(
		reason,
		label,
		words.map((word) => ({ word, glob: false })),
	);
}

/** A word a command writes (or may write), with whether the shell could expand it into several. */
export interface Target {
	word: string;
	glob: boolean;
	/** A destination directory (`-t DIR`, `tar -C`), as opposed to a file operand. */
	dir?: boolean;
	/** Names a remote host (`rsync x host:path`): always outside the project. */
	remote?: boolean;
}

/**
 * Why a command isn't read-only, and what kind of problem it is. `effect`
 * separates:
 * - undefined (plain): just not on the read-only list (`npm test`,
 *   `git commit`); a remembered rule may cover it.
 * - "write": writes files it names (`sed -i`, `sort -o`, `cp`, `tee`);
 *   `targets` (null = unknown) must all pass the project check
 *   (targetProblem) before a rule covers it.
 * - "exec": runs a program or writes somewhere unknowable (`sed -f`,
 *   `git -c`, `find -exec`, an unquoted glob); never covered, so `git log`
 *   can't cover `git log --output=…` outside the project nor `-c`.
 */
export interface Blocker {
	reason: string;
	effect?: "write" | "exec";
	/** Command as the reasons name it (`sed -i`, `cp`). */
	label?: string;
	targets?: Target[] | null;
	/** The words of a `cp`, `mv`, `ln` or `install`: where its files land depends on what is on disk (landings). */
	copy?: { name: string; args: string[]; globs: boolean[] };
}

export const plain = (reason: string): Blocker => ({ reason });

export const execBlock = (reason: string): Blocker => ({ reason, effect: "exec" });

export const writeBlock = (reason: string, label: string, targets: Target[] | null): Blocker => ({
	reason,
	effect: "write",
	label,
	targets,
});

export function writeFlagReason(label: string, flag: string, root?: string): string {
	if (root !== undefined && CHECKSUM_COMMANDS.includes(root))
		return `\`${label} ${flag}\` reads the file names to check from a file, so the files it reads can't be checked`;
	return `\`${label} ${flag}\` can write files or run programs`;
}

export function globReason(label: string, word: string): string {
	return `\`${label}\` has an unquoted glob or \`$\` expansion (\`${word}\`), which could expand into flags; quote it`;
}

/**
 * Values of one option in `args`: `-<short>` (the next word, or the rest of
 * its cluster when `attached`) and the `longs` (`--name=v`, `--name v`, any
 * abbreviation of at least `minLong` characters). `valueShort` lists other
 * short options that take a value, so their text is not scanned for the
 * flag. [] when the option is absent; null when a value can't be read
 * (missing, or attached where that isn't allowed). Stops at `--`.
 */
export function optionValues(
	args: readonly string[],
	short: string,
	longs: readonly string[],
	valueShort: string,
	attached: boolean,
	minLong = 3,
): string[] | null {
	const values: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (a === "--") break;
		if (a.startsWith("--")) {
			const name = a.split("=")[0];
			if (name.length < minLong || !longs.some((l) => l.startsWith(name))) continue;
			const value = a.includes("=") ? a.slice(name.length + 1) : args[++k];
			if (value === undefined) return null;
			values.push(value);
		} else if (/^-[^-]/.test(a)) {
			for (let c = 1; c < a.length; c++) {
				const ch = a[c];
				if (short !== "" && ch === short) {
					const rest = a.slice(c + 1);
					if (rest !== "") {
						if (!attached) return null;
						values.push(rest);
					} else {
						const value = args[++k];
						if (value === undefined) return null;
						values.push(value);
					}
					break;
				}
				if (valueShort.includes(ch)) {
					if (c === a.length - 1) k++; // its value is the next word
					break;
				}
			}
		}
	}
	return values;
}

/** Git globals that point git at another repository (its hooks/config run). */
export const GIT_REPO_FLAGS = new Set(["-C", "--git-dir", "--work-tree"]);

/**
 * Why a git invocation isn't read-only, or undefined when it is (also used
 * for `rtk git ...`; `label` names the command in the reason).
 */
/** Git forms that run a program named in their arguments (`rebase --exec`, `submodule foreach`, `bisect run`, `difftool -x`). */
export function gitProgramForm(sub: string, rest: string[]): string | undefined {
	const longName = (a: string): string => (a.startsWith("--") ? a.split("=")[0] : "");
	// getopt-style: any unambiguous abbreviation of the long option (at least `min` characters) counts
	const isLong = (a: string, full: string, min: number): boolean => longName(a).length >= min && full.startsWith(longName(a));
	const firstWord = rest.find((a) => !a.startsWith("-"));
	if (sub === "rebase" && rest.some((a) => /^-[a-zA-Z]*x/.test(a) || isLong(a, "--exec", 4))) return "`git rebase --exec` runs a command";
	if (sub === "submodule" && firstWord === "foreach") return "`git submodule foreach` runs a command in each submodule";
	if (sub === "bisect" && firstWord === "run") return "`git bisect run` runs a command";
	if (sub === "difftool" && rest.some((a) => a === "-x" || isLong(a, "--extcmd", 5))) return "`git difftool -x` runs a command";
	return undefined;
}

export function checkGitBranchArgs(rest: string[]): boolean {
	const shortWrite = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "-f", "-u", "-t"]);
	const longWrite = [
		"--delete",
		"--move",
		"--copy",
		"--force",
		"--set-upstream",
		"--unset-upstream",
		"--edit-description",
		"--track",
		"--no-track",
		"--create-reflog",
	];
	if (rest.some((a) => shortWrite.has(a) || longWrite.some((l) => a.startsWith(l)))) return false;
	// Positional args create a branch unless listing or a filter flag's value
	const valueFlags = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format"]);
	const listing = rest.includes("-l") || rest.includes("--list");
	for (let j = 0; j < rest.length; j++) {
		const a = rest[j];
		if (a.startsWith("-")) {
			if (valueFlags.has(a)) j++;
			continue;
		}
		if (!listing) return false;
	}
	return true;
}

/**
 * Options whose value may be a glob: every expansion keeps the option name, so
 * `--include=*.py` can only become more `--include=` words, never another flag.
 */
const GLOB_VALUE_OPTIONS = ["--include=", "--exclude=", "--exclude-dir=", "--glob=", "--iglob=", "-g"];

/**
 * True when the shell could expand this unquoted word into a flag, or into
 * several words that no check saw. Every expansion of a glob keeps the literal
 * text before its first glob character, so `src/*.py` can only become paths
 * under `src/`, and `--include=*.py` only more `--include=` words. A word that
 * starts with a glob (`*`, `*.py`, `{-x,y}`) can become anything, a file named
 * `--pre=./x.sh` among them, and `$` word-splits whatever its prefix says.
 */
export function globMayBecomeFlag(word: string): boolean {
	if (word.includes("$")) return true;
	const first = word.search(/[*?[{]/);
	if (first <= 0) return true;
	const prefix = word.slice(0, first);
	if (!prefix.startsWith("-")) return false;
	return !GLOB_VALUE_OPTIONS.some((option) => prefix.startsWith(option));
}
