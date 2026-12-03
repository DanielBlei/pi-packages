/**
 * Command and path analysis for pi-keeper.
 *
 * Two directions, deliberately different failure modes:
 *
 * - Read-only detection (`isReadOnlyCommand`) and remembered-prefix
 *   matching FAIL CLOSED: anything that can't be parsed confidently is not
 *   read-only / not covered, so the mode's fallback (ask/deny) applies.
 * - Deny/ask detection (`isPrivilegedCommand`, `isDangerousCommand`,
 *   `isSecretCommand`) must not FAIL OPEN: when the precise tokenizer gives
 *   up (substitution, subshells, redirects), a loose split still finds
 *   commands in command position, and `sh -c` / `eval` scripts are
 *   analyzed recursively. This is an accident guard, not a security
 *   boundary (it can't see inside scripts, aliases, or `make` targets).
 *
 * Tokenizer: quote-aware (single/double quotes, backslash escapes, `#`
 * comments); splits on `;`, `&`, `&&`, `|`, `||`, `|&` and newlines. Rejects
 * (returns null) command substitution, input redirection/heredocs,
 * subshells, unbalanced quotes, and output redirection to anything but the
 * literal /dev/null, an fd duplication (`2>&1`, `2>&-`), or (when a scratch
 * dir is given) a literal absolute path inside it.
 */

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	opendirSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	statSync,
	accessSync,
	constants as fsConstants,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from "node:path";

import {
	COMMAND_ARITY,
	COMMAND_RUNNERS,
	DANGEROUS_COMMANDS,
	pipModuleArgs,
	DANGEROUS_RAW_PATTERNS,
	DANGEROUS_ROOT_PREFIXES,
	FILE_WRITERS,
	GLOB_SENSITIVE_COMMANDS,
	isInterpreterName,
	MULTI_COMMAND_TOOLS,
	NEVER_REMEMBER,
	OUTPUT_FLAGS,
	OUTPUT_WRITERS,
	PRIVILEGE_COMMANDS,
	PROTECTED_DIRS,
	PROTECTED_FILES,
	READ_ONLY_BASH_COMMANDS,
	READ_ONLY_CONTAINER_SUBCOMMANDS,
	READ_ONLY_GH_GROUPS,
	READ_ONLY_GH_SUBCOMMANDS,
	READ_ONLY_KUBECTL_SUBCOMMANDS,
	READ_ONLY_KUBECTL_PAIRS,
	READ_ONLY_GIT_SUBCOMMANDS,
	READ_ONLY_PACKAGE_SUBCOMMANDS,
	READ_ONLY_RTK_SUBCOMMANDS,
	RTK_DISPLAY_FLAGS,
	RTK_PROXY_COMMANDS,
	REMOVAL_SUBCOMMANDS,
	RTK_RUNNERS,
	RUNNER_SUBCOMMANDS,
	RUNNER_VALUE_OPTIONS,
	SAFE_ENV_PREFIXES,
	SAFE_ENV_VARS,
	SAFETY_OFF_FLAGS,
	SECRET_FILE_PATTERNS,
	SECRET_HOME_PATHS,
	SHELLS,
	SHELL_RESERVED_WORDS,
	NEVER_RULE_ROOTS,
	WRAPPERS,
	WRITE_FLAGS,
	CHECKSUM_COMMANDS,
	PROGRAM_FLAGS,
	type FlagSpec,
	type OptionSpec,
	WRITE_INDICATORS,
} from "./modes.ts";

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

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

/**
 * True when the text holds a `$(` or backtick that is not escaped. A quoted one counts too: `sh -c`, `eval` and the
 * like run it, and bash joins a continued line first (`$\⏎(`). After an odd number of backslashes it is text, whatever the quotes around it.
 */
export function hasSubstitution(text: string): boolean {
	return [...text.matchAll(/(\\*)(?:\$(?:\\\n)*\(|`)/g)].some((m) => (m[1] as string).length % 2 === 0);
}

/** Inside double quotes a backslash escapes only these; before anything else bash keeps it. */
export function escapedInDouble(next: string | undefined): boolean {
	return next !== undefined && '$`"\\\n'.includes(next) && next !== "";
}

/**
 * Split a command into simple commands. Returns null when the command
 * cannot be parsed safely (see file header).
 */
export function tokenize(command: string, scratch?: Scratch): Segment[] | null {
	if (hasSubstitution(command)) return null;

	const segments: Segment[] = [];
	let argv: string[] = [];
	let globs: boolean[] = [];
	let word = "";
	let wordStarted = false;
	let wordGlob = false;
	let inSingle = false;
	let inDouble = false;
	let failed = false;
	let i = 0;

	const endWord = (): void => {
		if (wordStarted) {
			argv.push(word);
			globs.push(wordGlob);
		}
		word = "";
		wordStarted = false;
		wordGlob = false;
	};
	const endSegment = (): void => {
		endWord();
		if (argv.length === 0) {
			failed = true; // empty sub-command: leading/doubled separator
			return;
		}
		segments.push({ argv, globs });
		argv = [];
		globs = [];
	};

	while (i < command.length && !failed) {
		const ch = command[i] ?? "";

		if (inSingle) {
			if (ch === "'") inSingle = false;
			else word += ch;
			i++;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				// backslash-newline is a line continuation: bash removes both
				if (command[i + 1] === "\n") {
					i += 2;
					continue;
				}
				if (!escapedInDouble(command[i + 1])) {
					word += ch;
					i++;
					continue;
				}
				word += command[i + 1] ?? "";
				i += 2;
				continue;
			}
			if (ch === '"') inDouble = false;
			else word += ch;
			i++;
			continue;
		}

		if (ch === "\\") {
			// line continuation: the word goes on after the newline, and nothing starts
			if (command[i + 1] === "\n") {
				i += 2;
				continue;
			}
			word += command[i + 1] ?? "";
			wordStarted = true;
			i += 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			if (ch === "'") inSingle = true;
			else inDouble = true;
			wordStarted = true;
			i++;
			continue;
		}
		if (ch === " " || ch === "\t") {
			endWord();
			i++;
			continue;
		}
		if (ch === "&" && command[i + 1] === ">") {
			// &> / &>> : redirect stdout+stderr; handled by the `>` branch
			endWord();
			i++;
			continue;
		}
		if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
			// a line that holds only blanks or a comment is not a command
			if (ch === "\n" && argv.length === 0 && !wordStarted && /(^|[\n;&|])[ \t]*(#[^\n]*)?$/.test(command.slice(0, i))) {
				i++;
				continue;
			}
			endSegment();
			i++;
			// consume the rest of a compound operator (&&, ||, |&, ;;)
			while (i < command.length && ";|&\n".includes(command[i] ?? "")) i++;
			continue;
		}
		if (ch === "<" || ch === "(" || ch === ")") {
			return null; // input redirection / heredoc / process substitution / subshell
		}
		if (ch === ">") {
			// bare digit directly before `>` is an fd prefix (2>, 1>)
			if (wordStarted && /^[0-9]$/.test(word)) {
				word = "";
				wordStarted = false;
				wordGlob = false;
			} else {
				endWord();
			}
			i++;
			if (command[i] === ">") i++; // append form (>>)
			if (command[i] === "&") {
				// fd duplication or close: >&2, 2>&1, 2>&-
				i++;
				if (command[i] === "-") {
					i++;
					continue;
				}
				const fdStart = i;
				while (i < command.length && /[0-9]/.test(command[i] ?? "")) i++;
				if (i === fdStart) return null; // `>&file`
				continue;
			}
			// file target: only the literal /dev/null is write-free
			while (i < command.length && (command[i] === " " || command[i] === "\t")) i++;
			if (command.startsWith("/dev/null", i)) {
				const after = command[i + 9] ?? "";
				if (after === "" || " \t;|&\n<>".includes(after)) {
					i += 9;
					continue;
				}
			}
			const scratchEnd = scratch === undefined ? undefined : scratchRedirectEnd(command, i, scratch);
			if (scratchEnd !== undefined) {
				i = scratchEnd;
				continue;
			}
			return null;
		}
		if (ch === "#" && !wordStarted) {
			while (i < command.length && command[i] !== "\n") i++;
			continue;
		}
		// $"…" quotes like "…". $'…' quotes like '…' unless it holds a backslash (its escapes are not read, so the `$` stays)
		if (ch === "$") {
			const close = command.indexOf("'", i + 2);
			const plainAnsi = command[i + 1] === "'" && close !== -1 && !command.slice(i + 2, close).includes("\\");
			if (command[i + 1] === '"' || plainAnsi) {
				i++;
				continue;
			}
		}
		// globs, brace expansion and unquoted $ expansion can turn one word
		// into several (or into flags: `{-delete,}`, `x${IFS}-delete`)
		if (ch === "*" || ch === "?" || ch === "[" || ch === "$") wordGlob = true;
		if (ch === "{" && isBraceExpansion(command, i)) wordGlob = true;
		word += ch;
		wordStarted = true;
		i++;
	}

	if (failed || inSingle || inDouble) return null;
	endWord();
	if (argv.length > 0) segments.push({ argv, globs });
	return segments;
}

/** A `..` component in a shell word. */
const DOTDOT = /(^|\/)\.\.(\/|$)/;

/**
 * True when some `..` of a shell word cancels a symlink. The kernel follows the link before it climbs, so
 * resolving the text lands elsewhere: such a word is never a scratch path. `base` places a relative word.
 */
function climbsThroughLink(word: string, base: string): boolean {
	const parts: string[] = [];
	for (const part of (word.startsWith("/") ? word : `${base}/${word}`).split("/")) {
		if (part === "" || part === ".") continue;
		if (part !== "..") {
			parts.push(part);
			continue;
		}
		try {
			if (lstatSync(`/${parts.join("/")}`).isSymbolicLink()) return true;
		} catch {
			// a missing component: the kernel would not climb out of it
		}
		parts.pop();
	}
	return false;
}

/** Characters of a path literal we accept without expansion: no `$`, quotes, globs, `~`, backslash. */
export const LITERAL_PATH_CHARS = "A-Za-z0-9_\\-./+@:,=";

/**
 * End index of a redirect target at `start` that is a literal absolute path
 * inside the scratch dir, else undefined. Fail closed: variables, globs,
 * `~`, escapes and command substitution are never expanded, so any of them
 * (`> $SCRATCH/out`) is rejected like a redirect to any other file.
 */
function scratchRedirectEnd(command: string, start: number, scratch: Scratch): number | undefined {
	const quote = command[start];
	let path: string;
	let end: number;
	if (quote === "'" || quote === '"') {
		const close = command.indexOf(quote, start + 1);
		if (close === -1) return undefined;
		path = command.slice(start + 1, close);
		end = close + 1;
		if (!new RegExp(`^[${LITERAL_PATH_CHARS} ]+$`).test(path)) return undefined;
	} else {
		const m = new RegExp(`^[${LITERAL_PATH_CHARS}]+`).exec(command.slice(start));
		if (m === null) return undefined;
		path = m[0];
		end = start + path.length;
	}
	if (end < command.length && !" \t;|&\n<>".includes(command[end] ?? "")) return undefined; // adjacent text: not one literal word
	return path.startsWith("/") && !climbsThroughLink(path, "/") && isInsideScratch(path, scratch) ? end : undefined;
}

/**
 * True when the `{` at `start` opens a brace expansion: bash only expands
 * `{a,b}` and `{1..3}` forms, so `HEAD@{1}` and `stash@{0}` stay one word.
 */
function isBraceExpansion(command: string, start: number): boolean {
	let depth = 0;
	let expands = false;
	for (let j = start + 1; j < command.length; j++) {
		const ch = command[j] ?? "";
		if (" \t\n;&|<>()'\"".includes(ch)) return false; // word ends unclosed
		if (ch === "\\") {
			j++;
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") {
			if (depth === 0) return expands;
			depth--;
		} else if (ch === "," || (ch === "." && command[j + 1] === ".")) expands = true;
	}
	return false;
}

/**
 * Loose split for commands the tokenizer rejects: splits on separators,
 * substitution openers, and grouping, then takes whitespace words with
 * surrounding quotes trimmed. Only used to FIND deny/ask commands.
 */
function looseUnits(command: string): string[][] {
	// read the raw text and the continuation-joined copy: `su\<newline>do` is `sudo` to bash
	const joined = joinContinuations(command);
	const texts = joined === command ? [command] : [command, joined];
	return texts.flatMap((text) =>
		text
			.split(/\$\(|[`;&|\n(){}]/)
			.map((chunk) =>
				chunk
					// redirect operators split words; their targets stay (`x>>.git/y`)
					.split(/\s+|[0-9]*[<>]+&?/)
					.map((w) => w.replace(/^['"]+|['"]+$/g, ""))
					.filter((w) => w !== ""),
			)
			.filter((unit) => unit.length > 0),
	);
}

/**
 * Copy of text with bash line continuations removed: a backslash-newline
 * outside single quotes, unless the backslash is itself escaped (`\\` then a
 * real newline keeps both the backslash and the newline).
 */
function joinContinuations(text: string): string {
	let out = "";
	let quote: string | undefined;
	let comment = false;
	let wordStart = true;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i] ?? "";
		if (comment) {
			// a comment does not continue: its backslashes and newline are kept
			if (ch === "\n") {
				comment = false;
				wordStart = true;
			}
			out += ch;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			out += ch;
			continue;
		}
		if (ch === "\\") {
			if (text[i + 1] === "\n") {
				i++;
				continue;
			}
			out += ch + (text[i + 1] ?? "");
			i++;
			wordStart = false;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = undefined;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			wordStart = false;
		} else if (ch === "#" && wordStart) {
			comment = true;
		} else wordStart = " \t\n;&|()<>".includes(ch);
		out += ch;
	}
	return out;
}

/** Heredoc body or here-string, and the root of the command reading it. */
interface StdinFeed {
	consumer: string | undefined;
	/** The consumer's output is piped into a shell (`cat <<EOF | bash`). */
	pipedToShell: boolean;
	script: string;
	/**
	 * Bash expands `$(…)`, backticks and `$VAR` in the text (unquoted heredoc
	 * delimiter, or a here-string that isn't single-quoted), so the
	 * substitutions in it run as commands.
	 */
	expands: boolean;
}

const HERESTRING = /<<<\s*('[^']*'|"(?:[^"\\]|\\.)*"|(?:\$\([^)]*\)|[^\s;&|)])+)/g;
// Delimiter word: any quote or backslash in it makes the body literal
const HEREDOC = /<<(-?)[ \t]*((?:\\|['"])?[A-Za-z_][^\s;&|<>()]*)/;
const PIPE_TO_SHELL = /\|&?\s*(\S*\/)?(ba|z|da|k|fi)?sh\b/;

/**
 * True when the line text[from, end) ends in a backslash that bash reads as a
 * continuation: unescaped, outside single quotes, outside a `#` comment, and
 * not inside an unterminated quote. Scans from `from` so quotes and comments
 * begun earlier on the logical line count.
 */
function continuesAt(text: string, from: number, end: number): boolean {
	let quote: string | undefined;
	let comment = false;
	let wordStart = true;
	for (let i = from; i < end; i++) {
		const ch = text[i] ?? "";
		if (comment) {
			if (ch === "\n") {
				comment = false;
				wordStart = true;
			}
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 === end) return quote === undefined;
			i++;
			wordStart = false;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = undefined;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			wordStart = false;
			continue;
		}
		if (ch === "#" && wordStart) {
			comment = true;
			continue;
		}
		wordStart = " \t\n;&|()<>".includes(ch);
	}
	return false;
}

/** End of the logical line that starts at `from`: the first newline that no backslash continues, or -1. */
function logicalLineEnd(text: string, from: number): number {
	for (let end = text.indexOf("\n", from); end !== -1; end = text.indexOf("\n", end + 1)) {
		if (!continuesAt(text, from, end)) return end;
	}
	return -1;
}

/** Rest of the line from `index`, without the following heredoc body. */
function restOfLine(text: string, index: number): string {
	const end = text.indexOf("\n", index);
	return text.slice(index, end === -1 ? text.length : end);
}

/** The root of the command that reads a heredoc or here-string whose operator is at `index`. */
function feedConsumer(text: string, index: number): string | undefined {
	const unit = looseUnits(text.slice(0, index)).at(-1);
	const root =
		unit === undefined
			? undefined
			: stripPrefixes(
					unit,
					unit.map(() => false),
					false,
				)?.argv[0];
	return root === undefined ? undefined : basename(root);
}

/**
 * Remove heredoc bodies and here-strings from a command. Their text is
 * data (`cat > f <<EOF` with a `sudo …` line writes a file), so callers
 * scan only the feeds whose consumer is a shell (`bash <<< "sudo x"`) and
 * the substitutions bash expands in unquoted ones (see feedScripts).
 */
function extractStdinFeeds(command: string): { text: string; feeds: StdinFeed[] } {
	const feeds: StdinFeed[] = [];
	let text = command.replace(HERESTRING, (match: string, word: string, offset: number, whole: string) => {
		feeds.push({
			consumer: feedConsumer(whole, offset),
			pipedToShell: PIPE_TO_SHELL.test(restOfLine(whole, offset + match.length)),
			script: word.replace(/^(['"])([\s\S]*)\1$/, "$2"),
			expands: !word.startsWith("'"),
		});
		return " ";
	});

	// Each pass removes one operator, so the loop ends
	for (let m = HEREDOC.exec(text); m !== null; m = HEREDOC.exec(text)) {
		const consumer = feedConsumer(text, m.index);
		const opEnd = m.index + m[0].length;
		// the body starts after the logical line, which a backslash continues; the operator is read joined (`<<EOF\<newline>| sh`)
		const lineEnd = logicalLineEnd(text, m.index);
		if (lineEnd === -1) {
			text = text.slice(0, m.index) + text.slice(opEnd);
			continue;
		}
		const op = HEREDOC.exec(joinContinuations(text.slice(m.index, lineEnd))) ?? m;
		const stripTabs = op[1] === "-";
		const delimiter = op[2].replace(/['"\\]/g, "");
		const lines = text.slice(lineEnd + 1).split("\n");
		const end = lines.findIndex((l) => (stripTabs ? l.replace(/^\t+/, "") : l) === delimiter);
		feeds.push({
			consumer,
			pipedToShell: PIPE_TO_SHELL.test(joinContinuations(text.slice(opEnd, lineEnd))),
			script: lines.slice(0, end === -1 ? lines.length : end).join("\n"),
			expands: !/['"\\]/.test(op[2]),
		});
		const after = end === -1 ? "" : lines.slice(end + 1).join("\n");
		text = text.slice(0, m.index) + text.slice(opEnd, lineEnd + 1) + after;
	}
	return { text, feeds };
}

/**
 * Bodies of the `$(…)` and backtick substitutions in text that bash
 * expands. Escaped openers are literal. Fails closed: an unterminated
 * substitution runs to the end of the text, so words in it are still seen.
 * Nested substitutions stay inside their parent's script (callers recurse).
 */
function substitutionScripts(text: string): string[] {
	const scripts: string[] = [];
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "\\") {
			i += 2;
		} else if (ch === "$" && text[i + 1] === "(") {
			let depth = 1;
			let j = i + 2;
			for (; j < text.length && depth > 0; j++) {
				if (text[j] === "\\") j++;
				else if (text[j] === "(") depth++;
				else if (text[j] === ")") depth--;
			}
			scripts.push(text.slice(i + 2, depth === 0 ? j - 1 : j));
			i = j;
		} else if (ch === "`") {
			let j = i + 1;
			while (j < text.length && text[j] !== "`") j += text[j] === "\\" ? 2 : 1;
			scripts.push(text.slice(i + 1, j).replace(/\\`/g, "`"));
			i = j + 1;
		} else i++;
	}
	return scripts;
}

function isShellRead(consumer: string | undefined, pipedToShell: boolean): boolean {
	return pipedToShell || (consumer !== undefined && SHELLS.has(consumer));
}

/**
 * Scripts that run as commands: feeds a shell reads (fed to a shell
 * directly, or through a pipe: `cat <<EOF | bash`), plus the substitutions
 * in feeds bash expands (`cat <<EOF` with `$(sudo id)` in the body). Quoted
 * heredoc bodies read by anything else are data.
 */
function feedScripts(feeds: StdinFeed[]): string[] {
	return feeds.flatMap((f) => {
		const shellRead = isShellRead(f.consumer, f.pipedToShell);
		return [...(shellRead ? [f.script] : []), ...(f.expands ? substitutionScripts(f.script) : [])];
	});
}

// ---------------------------------------------------------------------------
// Prefix stripping (env assignments, wrappers)
// ---------------------------------------------------------------------------

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

/** Reserved words that can precede a command (stripped in loose mode). */
const SHELL_KEYWORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until"]);

function isSafeEnvVar(name: string): boolean {
	return SAFE_ENV_VARS.has(name) || SAFE_ENV_PREFIXES.some((p) => name.startsWith(p));
}

/** Flags of wrappers that consume the next word as their value. */
const WRAPPER_VALUE_FLAGS: Record<string, Set<string>> = {
	timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
	nice: new Set(["-n", "--adjustment"]),
	stdbuf: new Set(["-i", "-o", "-e"]),
	xargs: new Set(["-n", "-L", "-P", "-I", "-d", "-s", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file"]),
	env: new Set(["-u", "-C", "--unset", "--chdir"]),
};

/**
 * Strip leading env assignments and wrappers (`timeout 30`, `nice -n 5`,
 * bare `xargs`, ...).
 *
 * strict (read-only / allow matching): only known-safe env assignments are
 * stripped — any other assignment returns null; `env` and flagged `xargs`
 * are not stripped (they stay the root and fail the allowlist).
 * loose (deny/ask matching): every assignment, `env` (incl. `-S` scripts),
 * flagged `xargs` and leading shell keywords (`{`, `then`, `do`, ...) are
 * stripped, so a deny rule still sees the command that runs.
 */
function stripPrefixes(argv: string[], globs: boolean[], strict: boolean): Segment | null {
	let words = argv;
	let marks = globs;
	let i = 0;
	while (i < words.length) {
		const w = words[i];
		const assignment = ASSIGNMENT.exec(w);
		if (assignment !== null) {
			if (strict && !isSafeEnvVar(assignment[1])) return null;
			i++;
			continue;
		}
		// `if x; then sudo y; fi`: the command follows the keyword
		if (!strict && SHELL_KEYWORDS.has(w)) {
			i++;
			continue;
		}
		const isWrapper = WRAPPERS.has(w) || (!strict && w === "env");
		if (!isWrapper) break;
		if (w === "command" && (words[i + 1] === "-v" || words[i + 1] === "-V")) break; // query form
		if (w === "xargs" && strict && (words[i + 1] ?? "").startsWith("-")) break; // flagged xargs
		i++;
		const valueFlags = WRAPPER_VALUE_FLAGS[w] ?? new Set<string>();
		while (i < words.length && words[i].startsWith("-") && words[i] !== "-") {
			if (w === "env" && (words[i] === "-S" || words[i] === "--split-string")) {
				// env -S 'cmd args': the value is the command line
				const split = (words[i + 1] ?? "").split(/\s+/).filter(Boolean);
				words = [...split, ...words.slice(i + 2)];
				marks = words.map(() => false);
				i = 0;
				break;
			}
			if (valueFlags.has(words[i])) i++;
			i++;
		}
		if (w === "env") {
			while (i < words.length && ASSIGNMENT.test(words[i])) i++;
		}
		if (w === "timeout" && i < words.length) i++; // duration
		if (w === "nice" && /^-[0-9]+$/.test(words[i] ?? "")) i++;
	}
	return { argv: words.slice(i), globs: marks.slice(i) };
}

/** The command a unit really runs: leading keywords, assignments, wrappers (also by path), `exec` and rtk removed. */
export function launchedCommand(argv: readonly string[]): string[] {
	let words = [...argv];
	for (;;) {
		const before = words.length;
		const name = basename(words[0] ?? "");
		if (name !== words[0] && (name === "env" || WRAPPERS.has(name) || PIPE_WRAPPERS.has(name))) words[0] = name;
		if (words[0] === "exec") words = words.slice(1);
		words =
			stripPrefixes(
				words,
				words.map(() => false),
				false,
			)?.argv ?? words;
		words = canonicalize(stripPipeWrappers(words));
		if (words.length === before) return words;
	}
}

/** The command strings a launched command hands to a shell or runs itself (`bash -c`, `eval`, `rtk run`, `find -exec`). */
export function nestedScripts(unit: readonly string[]): string[] {
	const [root, ...args] = unit;
	if (root === undefined) return [];
	const scripts: string[] = [];
	if (SHELLS.has(basename(root))) {
		const script = shellScript(args);
		if (script !== undefined) scripts.push(script);
	}
	if (root === "eval") scripts.push(args.join(" "));
	if (root === "rtk") {
		const [sub, ...rest] = args.slice(args.findIndex((a) => !a.startsWith("-")));
		if (sub === "run" || RTK_RUNNERS.has(sub ?? "")) scripts.push(rest.join(" "));
	}
	for (const inner of runnerInner([...unit], false)) scripts.push(inner.map(shellWord).join(" "));
	return scripts;
}

/** The script of `sh -c`: the first operand, since options may follow -c (`bash -c -- 'x'`). */
function shellScript(args: readonly string[]): string | undefined {
	const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
	if (c === -1) return undefined;
	let s = c + 1;
	while (s < args.length && /^[-+]/.test(args[s])) {
		if (args[s] === "-o" || args[s] === "+o") s++;
		s++;
	}
	return args[s];
}

// ---------------------------------------------------------------------------
// Canonical form (rtk) and commit-message heredocs
// ---------------------------------------------------------------------------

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

/** True when a remembered (canonical) prefix also matches the rtk form. */
export function viaRtkToo(prefix: readonly string[]): boolean {
	return RTK_PROXY_COMMANDS.has(basename(prefix[0] ?? ""));
}

/** Roots whose `-m`/`--body` text is data: a commit or PR message. */
const MESSAGE_COMMANDS = new Set(["git", "gh", "glab"]);

const COMMIT_HEREDOC_HEAD =
	/"\$\([ \t]*cat[ \t]+<<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|\\([A-Za-z_][A-Za-z0-9_]*))[ \t]*\n/y;

/**
 * If a double-quoted word starting at `start` is exactly
 * `"$(cat <<'D'` NEWLINE body NEWLINE `D` [whitespace] `)"` (quoted
 * delimiter, `<<-` strips tabs, the FIRST line equal to `D` ends the body),
 * and a word ends right after it, returns the index after it.
 */
function commitHeredocEnd(command: string, start: number): number | undefined {
	COMMIT_HEREDOC_HEAD.lastIndex = start;
	const m = COMMIT_HEREDOC_HEAD.exec(command);
	if (m === null) return undefined;
	const delimiter = m[2] ?? m[3] ?? m[4];
	let pos = start + m[0].length;
	for (;;) {
		const lineEnd = command.indexOf("\n", pos);
		const line = command.slice(pos, lineEnd === -1 ? command.length : lineEnd);
		if ((m[1] === "-" ? line.replace(/^\t+/, "") : line) === delimiter) {
			const close = /^\s*\)"/.exec(command.slice(pos + line.length));
			if (close === null) return undefined; // more commands follow the first terminator
			const end = pos + line.length + close[0].length;
			return end === command.length || /[\s;&|]/.test(command[end] ?? "") ? end : undefined;
		}
		if (lineEnd === -1) return undefined; // unterminated
		pos = lineEnd + 1;
	}
}

/**
 * For analysis only: replaces the common `-m "$(cat <<'EOF' … EOF\n)"`
 * commit/PR body with a literal word, so the tokenizer sees
 * `git commit -m '<heredoc>'`. The body is data (`cat` prints it; a quoted
 * delimiter disables expansion), but only where the text is a message: the
 * word must start a word (after whitespace or `=`), outside quotes, in a
 * git/gh/glab command. Anything that deviates is left alone and the
 * tokenizer rejects it as before. The privilege/dangerous scanners keep
 * reading the original text.
 */
export function maskCommitHeredocs(command: string): string {
	if (!command.includes("<<")) return command;
	let out = "";
	let last = 0;
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (ch === "\\" && !inSingle) {
			i++;
		} else if (inSingle) {
			if (ch === "'") inSingle = false;
		} else if (inDouble) {
			if (ch === '"') inDouble = false;
		} else if (ch === "'") {
			inSingle = true;
		} else if (ch === '"') {
			const end = /[\s=]/.test(command[i - 1] ?? " ") ? commitHeredocEnd(command, i) : undefined;
			const unit = end === undefined ? undefined : looseUnits(command.slice(0, i)).at(-1);
			const root =
				unit === undefined
					? undefined
					: canonicalize(
							stripPrefixes(
								unit,
								unit.map(() => false),
								false,
							)?.argv ?? unit,
						)[0];
			if (end !== undefined && root !== undefined && MESSAGE_COMMANDS.has(basename(root))) {
				out += `${command.slice(last, i)}'<heredoc>'`;
				last = end;
				i = end - 1;
			} else inDouble = true;
		}
	}
	return out + command.slice(last);
}

/**
 * For analysis only: removes a heredoc that feeds `cat` (quoted delimiter, or unquoted with a body free of `$`, backticks and backslashes) when the line
 * redirects `cat`'s output (`cat > /scratch/x <<'EOF' … EOF`), leaving
 * `cat > /scratch/x`, so the tokenizer can judge the redirect target (only a
 * literal path in the scratch dir passes). The body is data: the delimiter is
 * quoted (no expansion), `cat` only prints it, and it is not piped to a
 * shell. Any other consumer (`sh <<'EOF' > f` runs the body), an unquoted
 * delimiter or an unterminated body is left alone and the tokenizer rejects
 * it as before. Without a scratch dir there is nothing to relax.
 */
export function maskScratchHeredocs(command: string, scratch: Scratch | undefined): string {
	if (scratch === undefined || !command.includes("<<")) return command;
	let text = command;
	for (let from = 0; ; ) {
		const m = HEREDOC.exec(text.slice(from));
		if (m === null) return text;
		const at = from + m.index;
		from = at + 2;
		const quoted = /['"\\]/.test(m[2]);
		if (text[at - 1] === "<" || (!quoted && m[1] === "-")) continue; // here-string, or `<<-` with an unquoted delimiter
		const opEnd = at + m[0].length;
		const lineStart = text.lastIndexOf("\n", at - 1) + 1;
		const lineEnd = text.indexOf("\n", opEnd);
		// a continued operator line is left to the normal checks
		if (lineEnd === -1 || continuesAt(text, at, lineEnd)) continue;
		const consumer = looseUnits(text.slice(lineStart, at)).at(-1)?.[0];
		const rest = restOfLine(text, opEnd);
		if (consumer === undefined || basename(consumer) !== "cat" || PIPE_TO_SHELL.test(rest) || !/>/.test(text.slice(lineStart, at) + rest))
			continue;
		const delimiter = m[2].replace(/['"\\]/g, "");
		const lines = text.slice(lineEnd + 1).split("\n");
		const end = lines.findIndex((l) => (m[1] === "-" ? l.replace(/^\t+/, "") : l) === delimiter);
		if (end === -1) continue;
		// an unquoted delimiter expands `$`, backticks and backslashes: only a body without them is plain data
		if (!quoted && /[$`\\]/.test(lines.slice(0, end).join("\n"))) continue;
		const after = lines.slice(end + 1);
		text = text.slice(0, at) + text.slice(opEnd, lineEnd) + (after.length > 0 ? `\n${after.join("\n")}` : "");
		from = at;
	}
}

/** Both analysis-only rewrites: commit/PR message heredocs and scratch-bound `cat` heredocs. */
function maskForAnalysis(command: string, scratch: Scratch | undefined): string {
	return maskScratchHeredocs(maskCommitHeredocs(command), scratch);
}

// ---------------------------------------------------------------------------
// Read-only detection
// ---------------------------------------------------------------------------

/** The first arg that makes `root` write, execute, or hang (WRITE_FLAGS). */
function writeFlag(root: string, args: string[], table: Record<string, FlagSpec> = WRITE_FLAGS): string | undefined {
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
function execFlag(name: string, args: string[]): string | undefined {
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
const AWK_COMMANDS = new Set(["awk", "gawk", "mawk", "nawk"]);

/**
 * Why an `awk` command line isn't read-only, or undefined when it is. Only a
 * command-line program is analysed: `-f`, `-i`/`--include` and `-l`/`--load`
 * name a program file, and any other flag is unknown, so all of those ask.
 * A file operand needs no analysis: the outside-read and secret rules judge
 * the paths of the whole command on their own.
 */
function awkBlocker(args: string[], argGlobs: boolean[]): Blocker | undefined {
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
function listTargets(words: readonly string[]): string {
	const shown = words.slice(0, 3).map((w) => `\`${shortWord(w)}\``);
	return shown.join(", ") + (words.length > 3 ? ", …" : "");
}

/** A path word cut for a reason line. */
function shortWord(word: string): string {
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
function sedBlocker(args: string[]): Blocker | undefined {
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
interface Target {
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
interface Blocker {
	reason: string;
	effect?: "write" | "exec";
	/** Command as the reasons name it (`sed -i`, `cp`). */
	label?: string;
	targets?: Target[] | null;
	/** The words of a `cp`, `mv`, `ln` or `install`: where its files land depends on what is on disk (landings). */
	copy?: { name: string; args: string[]; globs: boolean[] };
}

const plain = (reason: string): Blocker => ({ reason });
const execBlock = (reason: string): Blocker => ({ reason, effect: "exec" });
const writeBlock = (reason: string, label: string, targets: Target[] | null): Blocker => ({ reason, effect: "write", label, targets });

function writeFlagReason(label: string, flag: string, root?: string): string {
	if (root !== undefined && CHECKSUM_COMMANDS.includes(root))
		return `\`${label} ${flag}\` reads the file names to check from a file, so the files it reads can't be checked`;
	return `\`${label} ${flag}\` can write files or run programs`;
}

function globReason(label: string, word: string): string {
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
function optionValues(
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
const GIT_REPO_FLAGS = new Set(["-C", "--git-dir", "--work-tree"]);

/**
 * Why a git invocation isn't read-only, or undefined when it is (also used
 * for `rtk git ...`; `label` names the command in the reason).
 */
/** Git forms that run a program named in their arguments (`rebase --exec`, `submodule foreach`, `bisect run`, `difftool -x`). */
function gitProgramForm(sub: string, rest: string[]): string | undefined {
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

function gitBlocker(args: string[], cwd: string | undefined, label = "git", gitRepos?: readonly string[]): Blocker | undefined {
	const outputs = optionValues(args, "", ["--output"], "", false, 4);
	if (outputs === null || outputs.length > 0) {
		const words = outputs ?? [];
		return writeBlock(
			words.length === 0 ? `\`${label} --output\` writes a file` : `\`${label} --output\` writes ${listTargets(words)}`,
			`${label} --output`,
			outputs === null ? null : words.map((word) => ({ word, glob: false })),
		);
	}
	let i = 0;
	while (i < args.length && args[i].startsWith("-")) {
		const a = args[i];
		// -c / --config-env / --exec-path can make git run arbitrary programs
		if (a === "-c" || a.startsWith("--config-env") || a.startsWith("--exec-path")) {
			return execBlock(`\`${label} ${a.split("=")[0]}\` can make git run programs`);
		}
		// another repo's config can run programs (core.fsmonitor): cwd only
		const eq = a.startsWith("--") ? a.indexOf("=") : -1;
		const flag = eq === -1 ? a : a.slice(0, eq);
		const inline = eq === -1 ? undefined : a.slice(eq + 1);
		if (GIT_REPO_FLAGS.has(flag)) {
			const dir = inline ?? args[i + 1];
			// the target must be inside the cwd and in the cwd's own repo (a nested repo's hooks and fsmonitor would run)
			if (cwd === undefined || dir === undefined || foreignGitDir(resolvePath(dir, cwd), cwd, gitRepos)) {
				return execBlock(`\`${label} ${flag}\` points git outside the working directory (that repo's config and hooks would run)`);
			}
			if (inline === undefined) i++;
		} else if (a === "--namespace") {
			i++;
		}
		i++;
	}
	const sub = args[i];
	const rest = args.slice(i + 1);
	if (sub === undefined) return plain(`\`${label}\` without a subcommand`);
	if (READ_ONLY_GIT_SUBCOMMANDS.includes(sub)) {
		// git grep -O opens matches in a pager/editor command
		const opensPager = sub === "grep" && rest.some((a) => /^-O/.test(a) || a.startsWith("--open-files-in-pager"));
		return opensPager ? execBlock(`\`${label} grep -O\` opens matches in another program`) : undefined;
	}
	const program = gitProgramForm(sub, rest);
	if (program !== undefined) return execBlock(program);
	const withArgs = plain(`\`${[label, sub, rest[0]].filter((w) => w !== undefined).join(" ")}\` can change the repository`);
	switch (sub) {
		case "branch":
			return checkGitBranchArgs(rest) ? undefined : withArgs;
		case "tag": {
			if (rest.length === 0) return undefined;
			const listing = rest.includes("-l") || rest.includes("--list");
			const writing = rest.some((a) =>
				["-d", "--delete", "-a", "--annotate", "-s", "--sign", "-f", "--force", "-m", "-F", "-u", "--message", "--file"].some(
					(f) => a === f || a.startsWith(`${f}=`),
				),
			);
			return listing && !writing ? undefined : withArgs;
		}
		case "remote":
			return rest.every((a) => a === "-v" || a === "--verbose") || rest[0] === "show" || rest[0] === "get-url" ? undefined : withArgs;
		case "stash":
			return rest[0] === "list" || rest[0] === "show" ? undefined : withArgs;
		case "reflog":
			return rest[0] === undefined || rest[0] === "show" || rest[0].startsWith("-") ? undefined : withArgs;
		case "worktree":
			return rest[0] === "list" ? undefined : withArgs;
		case "config": {
			if (rest[0] === "get" || rest[0] === "list") return undefined;
			const reading = rest.some((a) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(a));
			const writing = rest.some((a) =>
				["--unset", "--unset-all", "--add", "--replace-all", "--edit", "-e", "--rename-section", "--remove-section"].includes(a),
			);
			return reading && !writing ? undefined : withArgs;
		}
		default:
			return plain(`\`${label} ${sub}\` isn't a read-only git command`);
	}
}

function checkGitBranchArgs(rest: string[]): boolean {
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
function globMayBecomeFlag(word: string): boolean {
	if (word.includes("$")) return true;
	const first = word.search(/[*?[{]/);
	if (first <= 0) return true;
	const prefix = word.slice(0, first);
	if (!prefix.startsWith("-")) return false;
	return !GLOB_VALUE_OPTIONS.some((option) => prefix.startsWith(option));
}

/** rtk subcommands that pass their args to a native command. */
const RTK_NATIVE: Record<string, string> = { find: "find", rg: "rg", grep: "rg", tree: "tree" };

/** Why an rtk invocation isn't read-only, or undefined when it is. */
function rtkBlocker(args: string[], globs: boolean[], cwd: string | undefined, gitRepos?: readonly string[]): Blocker | undefined {
	let i = 0;
	// only display-only global flags are known; any other changes what rtk does
	while (i < args.length && args[i].startsWith("-")) {
		if (!RTK_DISPLAY_FLAGS.test(args[i])) return plain(`\`rtk ${args[i]}\` is an rtk option that can't be checked`);
		i++;
	}
	const sub = args[i];
	if (sub === undefined) return plain("`rtk` without a subcommand");
	const rest = args.slice(i + 1);
	const restGlobs = globs.slice(i + 1);
	if (sub === "git") return gitBlocker(rest, cwd, "rtk git", gitRepos);
	const native = RTK_NATIVE[sub];
	if (native !== undefined) {
		const glob = rest.find((word, k) => restGlobs[k] && globMayBecomeFlag(word));
		if (glob !== undefined) return execBlock(globReason(`rtk ${sub}`, glob));
		return flagBlocker(native, rest, `rtk ${sub}`);
	}
	return READ_ONLY_RTK_SUBCOMMANDS.includes(sub) ? undefined : plain(`\`rtk ${sub}\` isn't on the read-only rtk list`);
}

/**
 * Why a `gh` invocation isn't read-only, or undefined when it is: `gh <pr|issue|run|repo|release>
 * <view|list|diff|status|checks>` (no leading flags, no --web), or `gh api` that can only GET.
 */
function ghBlocker(args: string[]): Blocker | undefined {
	const [group, sub] = args;
	const label = ["gh", group, sub].filter((w) => w !== undefined).join(" ");
	if (group === "api") return ghApiBlocker(args.slice(1));
	if (group === undefined || sub === undefined || !READ_ONLY_GH_GROUPS.includes(group) || !READ_ONLY_GH_SUBCOMMANDS.includes(sub)) {
		return plain(`\`${label}\` isn't a read-only gh command`);
	}
	// --web opens a browser
	if (args.slice(2).some((a) => a === "--web" || (/^-[A-Za-z]*w/.test(a) && !a.startsWith("--"))))
		return execBlock(`\`${label} --web\` opens a browser`);
	return undefined;
}

/** `gh api` is read-only when it can only send a GET: no fields, no input, no method but GET, no method-override header, not graphql. */
function ghApiBlocker(args: string[]): Blocker | undefined {
	const plainApi = plain("`gh api` can send a request that changes something (only plain GET requests are read-only)");
	let endpoint: string | undefined;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (a === "--") return plainApi;
		if (!a.startsWith("-")) {
			endpoint ??= a;
			continue;
		}
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const name = eq === -1 ? a : a.slice(0, eq);
			const value = eq === -1 ? undefined : a.slice(eq + 1);
			if (["--field", "--raw-field", "--input"].includes(name)) return plainApi;
			// another host gets the request (and the credentials for it)
			if (name === "--hostname") return plain("`gh api --hostname` sends the request to another host");
			if (name === "--method") {
				if ((value ?? args[++k])?.toUpperCase() !== "GET") return plainApi;
			} else if (name === "--header") {
				if (/override/i.test(value ?? args[++k] ?? "")) return plainApi;
			}
			continue;
		}
		// short cluster: -f/-F send fields, -X sets the method (value attached or next), -H a header
		if (/[fF]/.test(a)) return plainApi;
		const x = a.indexOf("X");
		if (x !== -1) {
			const rest = a.slice(x + 1);
			if ((rest !== "" ? rest : args[++k])?.toUpperCase() !== "GET") return plainApi;
		}
		const h = a.indexOf("H");
		if (h !== -1) {
			const rest = a.slice(h + 1);
			if (/override/i.test(rest !== "" ? rest : (args[++k] ?? ""))) return plainApi;
		}
	}
	// an absolute URL can point at any server
	if (endpoint !== undefined && /^https?:\/\//i.test(endpoint)) return plain("`gh api` with a full URL sends the request to another host");
	// graphql carries mutations in its query
	if (endpoint === undefined || /^\/?graphql/i.test(endpoint)) return plainApi;
	return undefined;
}

/** kubectl and oc options that point it at another cluster, user or kubeconfig (a kubeconfig can run a credential plugin). */
const KUBECTL_CONNECTION_FLAGS = new Set([
	"--kubeconfig",
	"--server",
	"-s",
	"--token",
	"--as",
	"--as-group",
	"--as-uid",
	"--username",
	"--password",
	"--client-certificate",
	"--client-key",
	"--certificate-authority",
	"--tls-server-name",
	"--proxy-url",
	"--cluster",
	"--user",
	"--context",
]);
/** More connection options only `oc` has. */
const OC_CONNECTION_FLAGS = new Set(["--insecure-skip-tls-verify", "--config"]);

/** kubectl options that read an arbitrary API path, write a profile file, or take a manifest (which may be a Secret). */
const KUBECTL_UNCHECKED_FLAGS = new Set(["--raw", "--profile", "--profile-output"]);

/** `oc` subcommands that only print (`project` only without a name; `whoami` only without a token flag). */
const OC_READ_ONLY_SUBCOMMANDS = ["whoami", "status", "projects", "api-versions", "project"];

/** kubectl/oc output formats that read a local template file (`-o go-template-file=path`). */
const KUBECTL_TEMPLATE_FILE_FORMATS = ["go-template-file", "jsonpath-file", "custom-columns-file"];

/** The local file an argument names through a template format (`jsonpath-file=/etc/passwd`), else the argument. */
function templateFilePath(word: string): string {
	return /(?:^|=|-o)(?:go-template-file|jsonpath-file|custom-columns-file)=(.+)$/.exec(word)?.[1] ?? word;
}

/** An argument naming one of those formats, spaced, glued or long (`-o go-template-file=p`, `--output=go-template-file=p`, `-ogo-template-file=p`). */
function isTemplateFileArg(arg: string): boolean {
	const value = arg.replace(/^-{1,2}o(?:utput)?=?/, "");
	return KUBECTL_TEMPLATE_FILE_FORMATS.some((format) => value === format || value.startsWith(`${format}=`));
}

/**
 * `kubectl|oc get|describe|logs|top|explain|version|api-resources` on the current cluster, plus `oc whoami|status|projects|api-versions|project`
 * (a leading namespace option stays on the same cluster); Secrets and OpenShift OAuth objects still ask, and so does an output template file,
 * which reads a local path the path checks never see. `root` is the command name (`kubectl` or `oc`).
 */
function kubectlBlocker(root: string, args: string[]): Blocker | undefined {
	const oc = root === "oc";
	// a leading namespace option (`-n ns`, `--namespace=ns`) selects a namespace on the same cluster, so it doesn't change what runs
	let at = 0;
	while (at < args.length && /^(-n|--namespace)(=|$)/.test(args[at])) at += args[at].includes("=") ? 1 : 2;
	const sub = args[at];
	// two-word subcommands that only print: `config current-context`, `rollout status`
	if (sub !== undefined && READ_ONLY_KUBECTL_PAIRS.has(`${sub} ${args[at + 1] ?? ""}`)) {
		const redirected = args
			.slice(at + 2)
			.some(
				(a) =>
					KUBECTL_CONNECTION_FLAGS.has(a.split("=")[0]) ||
					KUBECTL_UNCHECKED_FLAGS.has(a.split("=")[0]) ||
					/^-s./.test(a) ||
					isTemplateFileArg(a) ||
					/^-[fk]/.test(a) ||
					/^--(filename|kustomize)(=|$)/.test(a),
			);
		return redirected ? plain(`\`${root} ${sub} ${args[at + 1]}\` with these flags can't be checked`) : undefined;
	}
	if (sub === undefined || !(READ_ONLY_KUBECTL_SUBCOMMANDS.includes(sub) || (oc && OC_READ_ONLY_SUBCOMMANDS.includes(sub)))) {
		return plain(`\`${[root, sub].filter(Boolean).join(" ")}\` isn't a read-only ${root} command`);
	}
	const rest = args.slice(at + 1);
	if (
		rest.some((a) => KUBECTL_CONNECTION_FLAGS.has(a.split("=")[0]) || /^-s./.test(a) || (oc && OC_CONNECTION_FLAGS.has(a.split("=")[0])))
	) {
		return execBlock(`\`${root}\` pointed at another server, user or kubeconfig can't be checked`);
	}
	if (rest.some((a) => KUBECTL_UNCHECKED_FLAGS.has(a.split("=")[0]))) {
		return plain(`\`${root}\` with --raw or --profile can't be checked`);
	}
	if (oc && sub === "whoami" && rest.some((a) => a.split("=")[0] === "--show-token" || /^-[a-zA-Z]*t/.test(a))) {
		return plain("`oc whoami` with -t or --show-token prints your login token");
	}
	if (oc && sub === "project" && rest.some((a) => !a.startsWith("-"))) {
		return plain("`oc project` with a name switches the project and writes the kubeconfig");
	}
	// a manifest or kustomization can name a Secret
	if ((sub === "get" || sub === "describe") && rest.some((a) => /^-[fk]/.test(a) || /^--(filename|kustomize)(=|$)/.test(a))) {
		return plain(`\`${root} ${sub}\` from a file can't be checked (the manifest may be a Secret)`);
	}
	// `-o go-template-file=…` (likewise jsonpath/custom-columns) reads a local file the path checks never see
	if (rest.some(isTemplateFileArg)) {
		return plain(`\`${root} ${sub}\` with an output template file reads a local file that can't be checked`);
	}
	// Secret contents are credentials: reading them asks
	if (rest.some((a) => !a.startsWith("-") && /(^|[,/])secrets?(\.[a-z0-9.]+)?([,/]|$)/i.test(a))) {
		return plain(`\`${root} ${sub}\` of Secrets prints credentials`);
	}
	// OpenShift OAuth objects hold client secrets and access tokens
	if (rest.some((a) => !a.startsWith("-") && /(^|[,/])oauth(clients?|accesstokens?)(\.[a-z0-9.]+)?([,/]|$)/i.test(a))) {
		return plain(`\`${root} ${sub}\` of OAuth clients or tokens prints credentials`);
	}
	return undefined;
}

/** `docker` / `podman` ps, images, inspect, logs, version, info: the subcommand comes first, and no flag redirects the engine. */
function containerBlocker(root: string, args: string[]): Blocker | undefined {
	const sub = args[0];
	const listing = /^(volume|network|image|container)$/.test(sub ?? "") && args[1] === "ls";
	if (sub === undefined || !(listing || READ_ONLY_CONTAINER_SUBCOMMANDS.includes(sub))) {
		return plain(`\`${[root, sub].filter(Boolean).join(" ")}\` isn't a read-only ${root} command`);
	}
	// -H / --host / --context / --config / --connection / --url point at another engine or config
	const redirect = args
		.slice(1)
		.find((a) => /^(-H|-c|--host|--context|--config|--connection|--url|--remote|--identity)(=|$)/.test(a) || /^-H./.test(a));
	if (redirect !== undefined) return execBlock(`\`${root} ${redirect.split("=")[0]}\` points ${root} at another engine`);
	return undefined;
}

const HOSTNAME_READ_FLAGS = new Set([
	"-s",
	"-f",
	"-d",
	"-i",
	"-I",
	"-a",
	"-A",
	"--short",
	"--fqdn",
	"--long",
	"--domain",
	"--ip-address",
	"--all-ip-addresses",
	"--alias",
	"--all-fqdns",
]);

/** Variable names that usually hold credentials. */
export const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASS|CRED|AUTH/i;

/** Stricter credential names for echo/printf: whole `_`-separated parts only, so `GIT_AUTHOR_NAME`, `MONKEY` and `PASSENGER` don't match. */
const SECRET_PRINT_NAME = /(^|_)(KEY|TOKEN|SECRET|PASS(WORD|WD)?|CRED(ENTIALS?)?|AUTH(_TOKEN)?)(_|$)|API_?KEY/i;

/** Commands whose read-only classification depends on every argument, so it can't hold behind xargs. */
const XARGS_UNTRUSTED = new Set(["git", "rtk", "gh", "kubectl", "oc", "docker", "podman", "env", "printenv", "xxd"]);

/** Shell syntax words that start a loop, conditional or function. */
const SHELL_SYNTAX_WORDS = new Set([
	"for",
	"while",
	"until",
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"do",
	"done",
	"case",
	"esac",
	"select",
	"function",
	"{",
	"}",
	"!",
	"[[",
]);

/**
 * Why one simple command isn't read-only, or undefined when it is. The
 * single source of truth for read-only detection: isReadOnlySegment and
 * the dialog's "Why" line both come from here.
 */
function segmentBlocker(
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

	switch (root) {
		case "git":
			return gitBlocker(args, cwd, "git", gitRepos);
		case "xxd":
			// an outfile is a write target above; `-r` turns a dump back into bytes
			return xxdOperands(args, argGlobs).revert ? plain("`xxd -r` isn't on the read-only list") : undefined;
		case "rtk":
			return rtkBlocker(args, argGlobs, cwd, gitRepos);
		case "node":
			return args.length > 0 && args.every((a) => a === "--version" || a === "-v")
				? undefined
				: plain("`node` runs code (only `node --version` is read-only)");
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
			// a cd into a git repo the user granted (see inGrantedRepo) is no blocker, so git there can be judged
			// judged where it lands from the directory it runs in; a `..` that leaves from the session cwd still counts (`cd a && cd ..`)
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
			// `uniq in out` writes `out`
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
 * Flags the scratch-dir writers accept (anything else, such as `cp -t` or
 * `cp -s`, goes through the normal write check). `cp`/`mv` without them
 * would also be fine, but links and target-directory forms are not worth
 * analysing for a convenience.
 */
const SCRATCH_FLAGS: Record<string, { short: string; longs: string[] }> = {
	mkdir: { short: "pv", longs: ["--parents", "--verbose"] },
	touch: { short: "", longs: [] },
	cp: { short: "RrapvfnT", longs: ["--recursive", "--archive", "--preserve", "--verbose", "--force", "--no-clobber"] },
	mv: { short: "fnvT", longs: ["--force", "--no-clobber", "--verbose"] },
	tee: { short: "a", longs: ["--append"] },
	rm: { short: "rRfdv", longs: ["--recursive", "--force", "--dir", "--verbose"] },
	rmdir: { short: "pv", longs: ["--parents", "--verbose"] },
};

/** git clone options that can't run a program (no -c/--config, --template, -u/--upload-pack). */
const CLONE_FLAGS = new Set([
	"-q",
	"--quiet",
	"-v",
	"--verbose",
	"--progress",
	"--single-branch",
	"--no-single-branch",
	"--no-tags",
	"--shallow-submodules",
	"--recurse-submodules",
	"--bare",
	"--mirror",
	"-n",
	"--no-checkout",
	"--sparse",
]);
const CLONE_VALUE_FLAGS = new Set(["--depth", "-b", "--branch", "-j", "--jobs", "--filter"]);

/**
 * Writes that count as read-only for permission purposes because every
 * target is a literal path inside the scratch dir (the common need in plan
 * mode): `mkdir [-p]`, `touch`, `tee`, `cp` (the sources may be anywhere;
 * outside and secret ones still ask on their own), `mv` (sources too, since
 * it removes them: scratch to scratch only), `rm`/`rmdir` (strictly inside:
 * never the scratch dir itself) and `git clone <url> <path>` with options
 * that can't run a program. A target is absolute, or relative once an
 * earlier `cd` put the command inside the scratch dir (`dir`, the directory
 * the segment runs in). A secret file
 * name there still asks. Nothing else about these commands is relaxed.
 */
function scratchWriteOk(root: string, args: string[], globs: boolean[], scratch: Scratch | undefined, dir?: string): boolean {
	if (scratch === undefined) return false;
	const literal = new RegExp(`^[${LITERAL_PATH_CHARS}]+$`);
	const inScratchDir = dir !== undefined && isInsideScratch(dir, scratch);
	const place = (word: string, glob: boolean | undefined): string | undefined => {
		if (glob === true || !literal.test(word)) return undefined;
		if (!word.startsWith("/") && !inScratchDir) return undefined;
		return climbsThroughLink(word, dir ?? "/") ? undefined : resolve(dir ?? "/", word);
	};
	const inScratch = (word: string, glob: boolean | undefined): boolean => {
		const path = place(word, glob);
		return path !== undefined && isInsideScratch(path, scratch);
	};
	if (root === "git") return args[0] === "clone" && scratchCloneOk(args.slice(1), globs.slice(1), inScratch);
	const flags = Object.hasOwn(SCRATCH_FLAGS, root) ? SCRATCH_FLAGS[root] : undefined;
	if (flags === undefined) return false;
	const operands: Array<{ word: string; glob: boolean | undefined }> = [];
	let end = false;
	for (const [k, a] of args.entries()) {
		if (!end && a === "--") end = true;
		else if (end || a === "-" || !a.startsWith("-")) operands.push({ word: a, glob: globs[k] });
		else if (a.startsWith("--") ? !flags.longs.includes(a) : ![...a.slice(1)].every((c) => flags.short.includes(c))) return false;
	}
	if (operands.length === 0) return false;
	// the written paths: every operand, except the sources of cp (read, possibly from the project)
	const written = root === "cp" ? operands.slice(-1) : operands;
	if (root === "cp" && operands.length < 2) return false;
	if (root === "mv" && operands.length < 2) return false;
	const removes = root === "rm" || root === "rmdir";
	if (root === "cp" || root === "mv") {
		const landed = landings(root, args, dir, globs);
		if (landed === undefined) return false;
		const own = ownScratch(scratch);
		for (const path of landed.paths) {
			if (!isInsideScratch(path, scratch) || isSecretFile(path) || (landed.recursive && treeHasLinks(path) !== undefined)) return false;
			// `mv` takes a file away and may replace one: only creating commands count in a shared dir
			if (root === "mv" && (own === undefined || !isInsideScratch(path, own))) return false;
		}
	}
	return written.every((o, k) => {
		if (!inScratch(o.word, o.glob)) return false;
		// `mv` takes its sources away: like a removal, only from the session's own dir
		if (root === "mv" && k < written.length - 1) {
			const own = ownScratch(scratch);
			if (own === undefined || !isInsideScratch(place(o.word, o.glob) as string, own)) return false;
		}
		// deleting the scratch dir itself is not "inside" it
		if (removes && !isStrictlyInsideScratch(place(o.word, o.glob) as string, scratch)) return false;
		return root === "mkdir" || root === "touch" || removes || !isSecretFile(o.word);
	});
}

const COPIERS = new Set(["cp", "mv", "ln", "install"]);

/** The most entries looked at when a recursive copy lands on a tree that already exists. */
const LANDING_WALK_LIMIT = 2000;

/**
 * "links" when the tree at `dir` holds a symlink or a second name a recursive copy would write through,
 * "unchecked" when it is too large or unreadable to tell, else undefined.
 */
function treeHasLinks(dir: string): "links" | "unchecked" | undefined {
	const queue = [dir];
	let seen = 0;
	while (queue.length > 0) {
		const next = queue.pop() as string;
		let open;
		try {
			// entry by entry: a huge directory is not read whole just to hit the limit
			open = opendirSync(next);
			for (let entry = open.readSync(); entry !== null; entry = open.readSync()) {
				if (++seen > LANDING_WALK_LIMIT) return "unchecked";
				const path = join(next, entry.name);
				if (entry.isSymbolicLink() || (!entry.isDirectory() && hasSecondName(path))) return "links";
				if (entry.isDirectory()) queue.push(path);
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") return "unchecked";
		} finally {
			open?.closeSync();
		}
	}
	return undefined;
}

/**
 * Where `cp`, `mv`, `ln` or `install` puts its files: the destination, or `<dest>/<source name>` for each source
 * when the destination is a directory that exists. The directory alone says nothing: a link planted at one of
 * those names is written through. Undefined when the command or a source glob can't be read.
 */
function landings(
	name: string,
	args: string[],
	base: string | undefined,
	globs: readonly boolean[],
): { paths: string[]; recursive: boolean; intoDirectory: boolean } | undefined {
	const targets = fileWriterTargets(name, args, [...globs]);
	if (targets === null) return undefined;
	const dest = targets.find((t) => t.dir === true) ?? targets.at(-1);
	if (dest === undefined) return undefined;
	const sources = targets.filter((t) => t !== dest);
	const recursive =
		name === "cp" && args.some((a) => (a.startsWith("--") ? a === "--recursive" || a === "--archive" : /^-[A-Za-z]*[rRa]/.test(a)));
	const onto = args.some((a) => a === "--no-target-directory" || /^-[A-Za-z]*T/.test(a));
	const to = expandHome(dest.word, homedir(), base);
	if (base === undefined && !to.startsWith("/")) return undefined;
	const path = resolve(base ?? "/", to);
	let isDirectory = false;
	try {
		isDirectory = statSync(path).isDirectory();
	} catch {
		// not there yet: the destination itself is what gets written
	}
	if (!isDirectory || onto) return { paths: [path], recursive, intoDirectory: false };
	const paths: string[] = [];
	for (const source of sources) {
		let names = [source.word];
		if (source.glob) {
			const found = base === undefined && !source.word.startsWith("/") ? null : expandGlob(expandHome(source.word), base ?? "/");
			if (found === null) return undefined;
			names = found;
		}
		// `src/.` lands on the directory itself: join folds the `.`
		for (const n of names) paths.push(join(path, basename(n)));
	}
	return { paths, recursive, intoDirectory: true };
}

/** The extra targets a copy lands on, and whether it copies a tree onto one that holds links in a scratch dir. */
function landingTargets(
	blocker: Blocker,
	cwd: string | undefined,
	dir: string | null | undefined,
	scratch: Scratch | undefined,
): { extra: Target[]; throughLinks: { path: string; why: "links" | "unchecked" } | undefined } {
	const none = { extra: [], throughLinks: undefined };
	if (blocker.copy === undefined) return none;
	const base = dir === undefined ? cwd : (dir ?? undefined);
	const landed = landings(blocker.copy.name, blocker.copy.args, base, blocker.copy.globs);
	if (landed === undefined) return none;
	let throughLinks: { path: string; why: "links" | "unchecked" } | undefined;
	if (landed.recursive && scratch !== undefined) {
		for (const path of landed.paths) {
			const why = isInsideScratch(path, scratch) ? treeHasLinks(path) : undefined;
			if (why === undefined) continue;
			throughLinks = { path, why };
			break;
		}
	}
	// the destination itself is already a target; only the names inside a directory are new
	return { extra: landed.intoDirectory ? landed.paths.map((word) => ({ word, glob: false })) : [], throughLinks };
}

/** Commands that only create or change what they name: the ones a shared temp dir counts for. */
const SHARED_WRITERS = new Set(["mkdir", "touch", "tee", "cp", "git clone"]);

/** The scratch allowance of a writing command: removals, moves and everything else get the session's own dir only. */
function scratchForWriter(label: string | undefined, scratch: Scratch | undefined): Scratch | undefined {
	return SHARED_WRITERS.has(label ?? "") ? scratch : ownScratch(scratch);
}

/** Shells whose `-n` only parses a script. */
const SYNTAX_CHECK_SHELLS = new Set(["bash", "sh", "dash", "zsh", "ksh"]);

/**
 * `bash -n script.sh` (also sh, dash, zsh, ksh): the shell parses the files
 * and runs nothing. Exactly `-n` plus literal file names: no `-c`, `-s`,
 * `-i`, `--rcfile` or any other flag, no glob or expansion in a name.
 */
function isShellSyntaxCheck(name: string, args: string[], globs: boolean[]): boolean {
	if (!SYNTAX_CHECK_SHELLS.has(name) || args[0] !== "-n") return false;
	const files = args.slice(args[1] === "--" ? 2 : 1);
	const literal = new RegExp(`^[${LITERAL_PATH_CHARS}]+$`);
	return (
		files.length > 0 &&
		files.every((word, k) => !word.startsWith("-") && literal.test(word) && globs[(args[1] === "--" ? 2 : 1) + k] !== true)
	);
}

/** `cd <literal path>` landing in the scratch dir (or a directory in it): the shell is then still in a place the session owns. */
function cdIntoScratch(word: string, cwd: string, scratch: Scratch | undefined): boolean {
	// own dir only: after `cd` into a shared one, a tool that runs git would read config another agent wrote
	const own = ownScratch(scratch);
	return (
		own !== undefined &&
		new RegExp(`^[${LITERAL_PATH_CHARS}]+$`).test(word) &&
		!climbsThroughLink(word, cwd) &&
		isInsideScratch(resolvePath(word, cwd), own)
	);
}

/** `git clone [safe options] <url> <scratch path>`: exactly a source and a destination. */
function scratchCloneOk(args: string[], globs: boolean[], inScratch: (word: string, glob: boolean | undefined) => boolean): boolean {
	const operands: Array<{ word: string; glob: boolean | undefined }> = [];
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (a === "--") {
			operands.push(...args.slice(k + 1).map((word, j) => ({ word, glob: globs[k + 1 + j] })));
			break;
		}
		if (!a.startsWith("-")) {
			operands.push({ word: a, glob: globs[k] });
			continue;
		}
		const name = a.split("=")[0];
		if (CLONE_FLAGS.has(a)) continue;
		if (!CLONE_VALUE_FLAGS.has(name)) return false;
		if (!a.includes("=")) k++;
	}
	if (operands.length !== 2) return false;
	const [url, dest] = operands;
	// `ext::cmd` transports run a program; variables and globs hide what is fetched
	return url.glob !== true && !/[$`]|::/.test(url.word) && inScratch(dest.word, dest.glob);
}

/**
 * Flag-level blocker of a read-only-listed command (`root` = native name):
 * a WRITE_FLAGS flag is exec; an OUTPUT_FLAGS flag (`sort -o`, `tree -o`)
 * is a write to the named file. `label` names the command in the reason.
 */
function flagBlocker(root: string, args: string[], label: string): Blocker | undefined {
	const flag = writeFlag(root, args);
	if (flag !== undefined) return execBlock(writeFlagReason(label, flag, root));
	const spec = Object.hasOwn(OUTPUT_FLAGS, root) ? OUTPUT_FLAGS[root] : undefined;
	if (spec === undefined) return undefined;
	const values = optionValues(args, spec.short, spec.longs, spec.valueShort, spec.attached);
	if (values !== null && values.length === 0) return undefined;
	const flagLabel = `${label} -${spec.short}`;
	const reason = values === null ? `\`${flagLabel}\` writes a file` : `\`${flagLabel}\` writes ${listTargets(values)}`;
	return writeBlock(reason, flagLabel, values === null ? null : values.map((word) => ({ word, glob: false })));
}

/** `uniq in out` writes `out`; options that take a value are skipped when counting operands. */
function uniqBlocker(args: string[]): Blocker | undefined {
	const operands: string[] = [];
	let end = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (end || a === "-" || !a.startsWith("-")) operands.push(a);
		else if (a === "--") end = true;
		else if (a.startsWith("--")) {
			if (!a.includes("=") && a.length >= 4 && ["--skip-fields", "--skip-chars", "--check-chars"].some((l) => l.startsWith(a))) k++;
		} else if (/^-[A-Za-z0-9]*[fsw]$/.test(a)) k++; // `-f N`; `-f1` carries its value
	}
	if (operands.length <= 1) return undefined;
	const reason = "`uniq` with two files writes the second";
	return operands.length === 2
		? writeBlock(`\`uniq\` writes ${listTargets([operands[1]])}`, "uniq", [{ word: operands[1], glob: false }])
		: writeBlock(reason, "uniq", null);
}

/**
 * Targets of a FILE_WRITERS command: every operand, plus the directory of
 * `-t` / `--target-directory` (sources count too). null when they can't be
 * known: a flag not in the table (it might take a value), a missing flag
 * value, or no operands at all.
 */
function fileWriterTargets(name: string, args: string[], globs: boolean[]): Target[] | null {
	const spec = FILE_WRITERS[name];
	const targets: Target[] = [];
	let end = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (end || a === "-" || !a.startsWith("-")) {
			targets.push({ word: a, glob: globs[k] === true });
			continue;
		}
		if (a === "--") {
			end = true;
		} else if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const long = (eq === -1 ? a : a.slice(0, eq)).slice(2);
			if (spec.dir === true && long === "target-directory") {
				const value = eq === -1 ? args[++k] : a.slice(eq + 1);
				if (value === undefined) return null;
				targets.push({ word: value, glob: globs[k] === true, dir: true });
			} else if (spec.valueLongs.includes(long)) {
				if (eq === -1 && args[++k] === undefined) return null;
			} else if (spec.optionalLongs.includes(long)) {
				// optional value is attached only
			} else if (!spec.longs.includes(long) || eq !== -1) {
				return null;
			}
		} else {
			for (let c = 1; c < a.length; c++) {
				const ch = a[c];
				if (spec.dir === true && ch === "t") {
					const rest = a.slice(c + 1);
					const value = rest !== "" ? rest : args[++k];
					if (value === undefined) return null;
					targets.push({ word: value, glob: globs[k] === true, dir: true });
					break;
				}
				if (spec.valueFlags.includes(ch)) {
					if (c === a.length - 1 && args[++k] === undefined) return null;
					break;
				}
				if (!spec.flags.includes(ch)) return null;
			}
		}
	}
	return targets.length > 0 ? targets : null;
}

/** What `scanOptions` found in a command line. */
interface OptionScan {
	/** Flags seen, as `-x` or `--name`. */
	present: Set<string>;
	/** Values of the flags that take one, by flag. */
	values: Map<string, Target[]>;
	operands: Target[];
}

/**
 * Splits a command line by an OptionSpec: flags, flag values and operands.
 * null when a flag isn't in the table or lacks its value (the caller then
 * treats the targets as unknown). Long options must match exactly (no
 * getopt abbreviations: an abbreviation is just unknown), `--no-<flag>`
 * negates a listed flag, `--` ends the options, and a list flag swallows the
 * words after it up to the next flag.
 */
function scanOptions(spec: OptionSpec, args: readonly string[], globs: readonly boolean[]): OptionScan | null {
	const present = new Set<string>();
	const values = new Map<string, Target[]>();
	const operands: Target[] = [];
	const add = (flag: string, word: string, glob: boolean): void => {
		present.add(flag);
		values.set(flag, [...(values.get(flag) ?? []), { word, glob }]);
	};
	let end = false;
	let list: string | undefined;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		const glob = globs[k] === true;
		if (end) {
			operands.push({ word: a, glob });
			continue;
		}
		if (list !== undefined && (!a.startsWith("-") || a === "-")) {
			add(list, a, glob);
			continue;
		}
		list = undefined;
		if (a === "--") {
			end = true;
		} else if (a === "-" || !a.startsWith("-")) {
			operands.push({ word: a, glob });
		} else if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const name = (eq === -1 ? a : a.slice(0, eq)).slice(2);
			const inline = eq === -1 ? undefined : a.slice(eq + 1);
			if (spec.longs.includes(name) || (name.startsWith("no-") && spec.longs.includes(name.slice(3)))) {
				if (inline !== undefined) return null;
				present.add(`--${name}`);
			} else if (spec.valueLongs.includes(name) || spec.outLongs.includes(name)) {
				const value = inline ?? args[++k];
				if (value === undefined) return null;
				add(`--${name}`, value, glob || globs[k] === true);
			} else return null;
		} else {
			for (let c = 1; c < a.length; c++) {
				const ch = a[c];
				if (spec.outFlags.includes(ch) || spec.valueFlags.includes(ch)) {
					const rest = a.slice(c + 1);
					const value = rest !== "" ? rest : args[++k];
					if (value === undefined) return null;
					add(`-${ch}`, value, glob || globs[k] === true);
					break;
				}
				if (spec.listFlags.includes(ch)) {
					present.add(`-${ch}`);
					list = `-${ch}`;
					if (a.slice(c + 1) !== "") add(list, a.slice(c + 1), glob);
					break;
				}
				if (!spec.flags.includes(ch)) return null;
				present.add(`-${ch}`);
			}
		}
	}
	return { present, values, operands };
}

/** `rsync x host:path`, `rsync://…`: a destination on another machine. */
function isRemoteSpec(word: string): boolean {
	return /^[a-z+]+:\/\//i.test(word) || /^[^/]*:/.test(word);
}

/** The old tar style `tar czf out.tgz dir`: letters without a dash, each value-taking letter followed by its word, in order. */
function expandOldTar(args: string[], globs: boolean[]): { args: string[]; globs: boolean[] } | null {
	if (!/^[A-Za-z]+$/.test(args[0] ?? "")) return { args, globs };
	const outArgs: string[] = [];
	const outGlobs: boolean[] = [];
	let next = 1;
	for (const letter of args[0]) {
		outArgs.push(`-${letter}`);
		outGlobs.push(false);
		if (OUTPUT_WRITERS.tar.outFlags.includes(letter) || OUTPUT_WRITERS.tar.valueFlags.includes(letter)) {
			if (next >= args.length) return null;
			outArgs.push(args[next]);
			outGlobs.push(globs[next] === true);
			next++;
		}
	}
	return { args: [...outArgs, ...args.slice(next)], globs: [...outGlobs, ...globs.slice(next)] };
}

/**
 * Files a curl `-w`/`--write-out` format writes: each `%output{FILE}` (curl 8.3+,
 * a leading `>>` appends). A format read from a file (`@f`, `-` for stdin) can't
 * be inspected and an unterminated `%output{` has no file, so both are unknown
 * targets (glob = never judged safe), as is the `-` that `%output{-}` could mean.
 */
function writeOutTargets(formats: readonly Target[]): Target[] {
	const unknown = (): Target => ({ word: "-", glob: true });
	return formats.flatMap((format) => {
		if (format.word.startsWith("@") || format.word === "-") return [unknown()];
		const targets: Target[] = [];
		let rest = format.word;
		for (let at = rest.indexOf("%output{"); at !== -1; at = rest.indexOf("%output{")) {
			rest = rest.slice(at + "%output{".length);
			const end = rest.indexOf("}");
			if (end === -1) return [...targets, unknown()];
			const file = rest.slice(0, end).replace(/^>>/, "");
			targets.push(file === "" || file === "-" ? unknown() : { word: file, glob: format.glob });
			rest = rest.slice(end + 1);
		}
		return targets;
	});
}

/** The xxd options that take a value; each regex matches the rest of a long spelling (`-cols`, `-seek`), after which the value is the next word. */
const XXD_VALUE_FLAGS: Record<string, RegExp> = { c: /^ols/, g: /^roup/, l: /^en/, n: /^ame/, o: /^ffset/, s: /^(kip|eek)/, R: /^$/ };

/**
 * The operands of `xxd [options] [infile [outfile]]` and whether `-r` is set, read as xxd reads them: an option
 * is named by its first letter, its value is attached (`-l16`) or the next word, and the first operand or `--`
 * ends the options.
 */
function xxdOperands(args: string[], globs: boolean[]): { operands: Target[]; revert: boolean } {
	let revert = false;
	let k = 0;
	for (; k < args.length; k++) {
		const a = args[k] ?? "";
		if (a === "--") {
			k++;
			break;
		}
		if (a === "-" || !a.startsWith("-")) break;
		const flag = a.startsWith("--") ? a.slice(1) : a;
		const letter = flag[1] ?? "";
		const rest = flag.slice(2);
		if (letter === "r") revert = true;
		// `-capitalize` is not `-c` with a value
		if (
			Object.hasOwn(XXD_VALUE_FLAGS, letter) &&
			!(letter === "c" && rest.startsWith("apitalize")) &&
			(rest === "" || XXD_VALUE_FLAGS[letter]?.test(rest))
		)
			k++;
	}
	return { operands: args.slice(k).map((word, j) => ({ word, glob: globs[k + j] === true })), revert };
}

/**
 * Values of an output-file option, in clusters (`-co out`) and as `--long=out` or an abbreviation of it.
 * `valueShort` lists the other short options whose value is the rest of the word or the next one.
 */
function outputOptionTargets(args: string[], globs: boolean[], short: string, long: string, minLong: number, valueShort: string): Target[] {
	const targets: Target[] = [];
	for (let k = 0; k < args.length; k++) {
		const a = args[k] ?? "";
		if (a === "--") break;
		let value: string | undefined;
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const name = (eq === -1 ? a : a.slice(0, eq)).toLowerCase();
			if (name.length < minLong || !long.startsWith(name)) continue;
			value = eq === -1 ? args[++k] : a.slice(eq + 1);
		} else if (a.startsWith("-")) {
			for (let c = 1; c < a.length; c++) {
				const ch = a[c] ?? "";
				if (short.includes(ch)) {
					value = a.slice(c + 1) || args[++k];
					break;
				}
				if (valueShort.includes(ch)) {
					if (c === a.length - 1) k++;
					break;
				}
			}
		}
		// `-` is stdout
		if (value !== undefined && value !== "" && value !== "-") targets.push({ word: value, glob: globs[k] === true });
	}
	return targets;
}

/** The words that are neither options nor an option's value; `short` and `longs` list the options that take one. */
function positionals(args: string[], globs: boolean[], short: string, longs: readonly string[]): Target[] {
	const words: Target[] = [];
	let end = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k] ?? "";
		if (end || a === "-" || !a.startsWith("-")) words.push({ word: a, glob: globs[k] === true });
		else if (a === "--") end = true;
		else if (a.startsWith("--")) {
			if (a.length > 2 && longs.some((long) => long.startsWith(a))) k++;
		} else {
			const at = [...a].findIndex((ch, c) => c > 0 && short.includes(ch));
			if (at !== -1 && at === a.length - 1) k++;
		}
	}
	return words;
}

/**
 * What `mktemp` creates when the line names the place: `-p DIR` / `--tmpdir=DIR` joined with the template, else a
 * template relative to where it runs. Without either, or directly in the temp dir, it only adds a fresh temp entry
 * like a bare `mktemp`; `-u` creates nothing.
 */
function mktempTargets(args: string[], globs: boolean[]): Target[] | undefined {
	const templates: Target[] = [];
	let dir: Target | undefined;
	let inTemp = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k] ?? "";
		const place = (word: string): void => {
			if (word === "") inTemp = true;
			else dir = { word, glob: globs[k] === true };
		};
		if (a.startsWith("--") && a !== "--") {
			const eq = a.indexOf("=");
			const name = eq === -1 ? a : a.slice(0, eq);
			if ("--tmpdir".startsWith(name)) place(eq === -1 ? "" : a.slice(eq + 1));
			else if (name.length > 3 && "--dry-run".startsWith(name)) return undefined;
			else if ("--suffix".startsWith(name) && eq === -1) k++;
		} else if (a.length > 1 && a.startsWith("-") && a !== "--") {
			for (let c = 1; c < a.length; c++) {
				if (a[c] === "u") return undefined;
				if (a[c] === "t") inTemp = true;
				if (a[c] === "p") {
					place(a.slice(c + 1) || (args[++k] ?? ""));
					break;
				}
			}
		} else if (a !== "--") templates.push({ word: a, glob: globs[k] === true });
	}
	const template = templates[0];
	if (dir === undefined && (inTemp || template === undefined)) return undefined;
	const name = template?.word ?? "tmp.XXXXXXXXXX";
	const made = dir === undefined || name.startsWith("/") ? name : `${dir.word.replace(/\/+$/, "")}/${name}`;
	const parent = made.slice(0, made.lastIndexOf("/")).replace(/\/+$/, "");
	if (["/tmp", tmpdir(), "$TMPDIR", "${TMPDIR}"].includes(parent)) return undefined;
	return [{ word: made, glob: dir?.glob === true || template?.glob === true }];
}

/** `git config` flags whose next word is a value; `-f`/`--file` name the file instead. */
const GIT_CONFIG_VALUE_FLAGS = new Set(["-t", "--type", "--blob", "--default", "--comment", "--value", "--url"]);
const GIT_CONFIG_WRITE_FLAGS = ["--add", "--replace-all", "--unset", "--unset-all", "--remove-section", "--rename-section", "--edit"];

/**
 * The files a writing `git config -f FILE` changes (the words after `config`). It writes with a write flag or
 * subcommand, or with a key and a value; `--get…`, `--list` and a lone key only read.
 */
function gitConfigTargets(args: string[], globs: boolean[]): Target[] | undefined {
	const files: Target[] = [];
	let writes = false;
	let reads = false;
	let words = 0;
	for (let k = 0; k < args.length; k++) {
		const a = args[k] ?? "";
		const file = /^(?:--fil(?:e)?(?:=(.*))?|-[elz]*f(.*))$/s.exec(a);
		if (file !== null) {
			const attached = file[1] ?? (file[2] || undefined);
			if (/^-[elz]*e/.test(a)) writes = true;
			if (/^-[elz]*l/.test(a)) reads = true;
			const word = attached ?? args[++k];
			if (word !== undefined) files.push({ word, glob: globs[k] === true });
		} else if (a.startsWith("--") && a.length > 2) {
			const name = a.split("=")[0] ?? a;
			if (name.length > 3 && GIT_CONFIG_WRITE_FLAGS.some((flag) => flag.startsWith(name))) writes = true;
			else if (/^--(get|li)/.test(name)) reads = true;
			else if (GIT_CONFIG_VALUE_FLAGS.has(a)) k++;
		} else if (/^-[elz]+$/.test(a)) {
			writes ||= a.includes("e");
			reads ||= a.includes("l");
		} else if (GIT_CONFIG_VALUE_FLAGS.has(a)) k++;
		else if (words === 0 && (a === "get" || a === "list")) return undefined;
		else if (words === 0 && /^(set|unset|edit|remove-section|rename-section)$/.test(a)) writes = true;
		else words++;
	}
	return files.length > 0 && (writes || (!reads && words > 1)) ? files : undefined;
}

/**
 * The paths written by commands that are in neither writer table: `shuf -o`,
 * `perl -i`, `gzip`, `git init`, `find -fprint` and the like. undefined when
 * this call of the command writes nothing by these shapes.
 */
/** The flags of the git subcommands below that take the next word as their value. */
const GIT_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
	init: new Set(["-b", "--initial-branch", "--template", "--separate-git-dir", "--object-format", "--ref-format"]),
	clone: new Set([
		"-o",
		"--origin",
		"-b",
		"--branch",
		"-u",
		"--upload-pack",
		"-c",
		"--config",
		"-j",
		"--jobs",
		"--depth",
		"--shallow-since",
		"--shallow-exclude",
		"--reference",
		"--reference-if-able",
		"--separate-git-dir",
		"--template",
		"--server-option",
		"--filter",
		"--bundle-uri",
		"--ref-format",
		"--revision",
	]),
	worktree: new Set(["-b", "-B", "--reason"]),
};

function namedWriteTargets(name: string, args: string[], globs: boolean[]): Target[] | undefined {
	const at = (k: number): Target => ({ word: args[k] ?? "", glob: globs[k] === true });
	const operands: Target[] = [];
	args.forEach((a, k) => {
		if (!a.startsWith("-")) operands.push(at(k));
	});
	const valueOf = (...flags: string[]): Target[] =>
		args.flatMap((a, k) => {
			if (flags.includes(a) && args[k + 1] !== undefined) return [at(k + 1)];
			const long = flags.find((f) => f.startsWith("--") && a.startsWith(`${f}=`));
			return long === undefined ? [] : [{ word: a.slice(long.length + 1), glob: globs[k] === true }];
		});
	const some = (targets: Target[]): Target[] | undefined => (targets.length > 0 ? targets : undefined);
	const here: Target = { word: ".", glob: false };
	const has = (pattern: RegExp): boolean => args.some((a) => pattern.test(a));
	switch (name) {
		case "find":
			return some(valueOf("-fprint", "-fprint0", "-fprintf", "-fls"));
		case "shuf":
			return some(valueOf("-o", "--output"));
		case "openssl":
			return some(valueOf("-out", "-keyout"));
		case "cargo":
			return some(valueOf("--target-dir"));
		case "sponge":
			return some(operands);
		case "split":
			return operands.length > 1 ? operands.slice(-1) : undefined;
		case "csplit":
			// the files are `<prefix>NN`
			return some([...outputOptionTargets(args, globs, "f", "--prefix", 3, "bn"), ...(operands.length > 1 ? operands.slice(-1) : [])]);
		case "mkfifo":
			return some(positionals(args, globs, "m", ["--mode"]));
		case "mknod":
			return some(positionals(args, globs, "m", ["--mode"]).slice(0, 1));
		case "chgrp":
			return some(positionals(args, globs, "", ["--reference", "--from"]).slice(has(/^--ref/) ? 0 : 1));
		case "mktemp":
			return mktempTargets(args, globs);
		case "scp": {
			// a download or a local copy writes the last operand
			const paths = positionals(args, globs, "cDFiJloPSX", []);
			const to = paths.length > 1 ? paths[paths.length - 1] : undefined;
			return to === undefined || isRemoteSpec(to.word) ? undefined : [to];
		}
		case "xxd": {
			// everything after the infile: an unquoted `$flags` in front would shift the outfile along
			const given = xxdOperands(args, globs).operands;
			// a lone glob or brace word can name both files
			return some(given.length === 1 && given[0]?.glob ? given : given.slice(1).filter((t) => t.word !== "-"));
		}
		case "less":
			// `-o`/`--log-file` and `-O`/`--LOG-FILE` copy the input into a file. Number options (`-x4`) are not
			// listed as taking a value: less reads further flags after their digits.
			return some(outputOptionTargets(args, globs, "oO", "--log-file", 5, 'DkpPtT"#'));
		case "iconv":
			return some(outputOptionTargets(args, globs, "o", "--output", 3, "ft"));
		case "gzip":
		case "gunzip":
		case "bzip2":
		case "bunzip2":
		case "xz":
		case "unxz":
		case "zstd":
		case "unzstd":
			return has(/^(--(stdout|to-stdout|list|test|help|version)|-[a-zA-Z0-9]*[cltV][a-zA-Z0-9]*)$/)
				? undefined
				: some(valueOf("-o").concat(operands));
		case "patch": {
			if (has(/^--(dry-run|help|version)$/)) return undefined;
			const out = valueOf("-o", "--output", "-d", "--directory");
			return out.length > 0 ? out : operands.length > 0 ? operands.slice(0, 1) : [here];
		}
		case "yq":
			return has(/^(-i|--inplace)$/) ? some(operands.slice(1)) : undefined;
		case "perl": {
			if (!has(/^-[a-hj-zA-Z0-9]*i/)) return undefined;
			// the word after -e is the program, not a file
			return some(operands.filter((t) => !args.some((a, k) => /^-[a-zA-Z0-9]*e$/i.test(a) && args[k + 1] === t.word)));
		}
		case "git": {
			let i = 0;
			while (i < args.length && (args[i] ?? "").startsWith("-"))
				i += ["-C", "-c", "--git-dir", "--work-tree"].includes(args[i] ?? "") ? 2 : 1;
			const sub = args[i];
			// `git -C d config -f x` writes `d/x`; a `-C` nobody can read leaves the name as typed
			const moved = args
				.slice(0, i)
				.reduce((at, a, k) => (args[k - 1] !== "-C" ? at : /^[/~]/.test(a) || at === "" ? a : `${at}/${a}`), "");
			const inMoved = (t: Target): Target =>
				moved === "" || /^[/~]/.test(t.word) || /[$`*?[{]/.test(moved) ? t : { ...t, word: `${moved}/${t.word}` };
			const words: Target[] = [];
			for (let k = i + 1; k < args.length; k++) {
				const arg = args[k] ?? "";
				if (Object.hasOwn(GIT_VALUE_FLAGS, sub ?? "") && GIT_VALUE_FLAGS[sub ?? ""]?.has(arg)) k++;
				else if (!arg.startsWith("-")) words.push(at(k));
			}
			if (sub === "config") return gitConfigTargets(args.slice(i + 1), globs.slice(i + 1))?.map(inMoved);
			if (sub === "init") return words.length > 0 ? words.slice(-1) : undefined;
			if (sub === "clone") return words.length > 1 ? words.slice(-1) : undefined;
			if (sub === "worktree" && args[i + 1] === "add") return words.slice(1, 2);
			if (sub === "archive") return some(valueOf("-o", "--output"));
			if (sub === "format-patch") return some(valueOf("-o", "--output-directory"));
			if (sub === "bundle" && args[i + 1] === "create") return words.slice(1, 2);
			return undefined;
		}
		default:
			return undefined;
	}
}

/**
 * Write targets of an OUTPUT_WRITERS command (the files and directories it
 * writes or extracts into), [] when it writes nothing (`curl URL` prints,
 * `tar -t` lists), null when they can't be known (an unlisted flag, a missing
 * value, no mode). What the flags mean:
 * - curl: the output flags; `-O`/`--remote-name[-all]` saves into the cwd.
 * - wget: the output flags; without `-O` and `-P` it saves into the cwd.
 * - tar: creating (`c r u A`) writes `-f`; extracting (`x`) writes `-C` or
 *   the cwd; listing/diffing (`t d`) writes nothing; any other mix is unknown.
 * - zip: the archive operand (or `-O`), plus `-b`.
 * - unzip: `-d`, else the cwd; `-l -t -p -v` write nothing.
 * - rsync: the destination (the last operand of two or more), plus the
 *   backup, temp, partial-dir, log and batch outputs.
 */
function outputWriterTargets(name: string, args: string[], globs: boolean[]): Target[] | null {
	const spec = OUTPUT_WRITERS[name];
	let argv = args;
	let marks = globs;
	if (name === "tar") {
		const expanded = expandOldTar(args, globs);
		if (expanded === null) return null;
		argv = expanded.args;
		marks = expanded.globs;
	}
	const scan = scanOptions(spec, argv, marks);
	if (scan === null) return null;
	const has = (...flags: string[]): boolean => flags.some((f) => scan.present.has(f));
	const get = (...flags: string[]): Target[] => flags.flatMap((f) => scan.values.get(f) ?? []);
	const cwd: Target = { word: ".", glob: false };
	const outs = [...spec.outFlags].flatMap((c) => get(`-${c}`)).concat(spec.outLongs.flatMap((l) => get(`--${l}`)));
	switch (name) {
		case "curl": {
			const saved = has("-O", "--remote-name", "--remote-name-all") && get("--output-dir").length === 0 ? [...outs, cwd] : outs;
			return [...saved, ...writeOutTargets(get("-w", "--write-out"))];
		}
		case "wget":
			return has("-O", "--output-document") || get("-P", "--directory-prefix").length > 0 ? outs : [...outs, cwd];
		case "tar": {
			const creating = has("-c", "-r", "-u", "-A", "--create", "--append", "--update", "--catenate", "--concatenate");
			const extracting = has("-x", "--extract", "--get");
			const reading = has("-t", "-d", "--list", "--diff", "--compare");
			if (Number(creating) + Number(extracting) + Number(reading) !== 1) return null;
			if (reading) return [];
			if (creating) return get("-f", "--file").length > 0 ? get("-f", "--file") : null;
			return get("-C", "--directory").length > 0 ? get("-C", "--directory") : [cwd];
		}
		case "zip": {
			const archive = get("-O", "--output-file");
			const written = archive.length > 0 ? archive : scan.operands.slice(0, 1);
			return written.length === 0 ? null : [...written, ...get("-b", "--temp-path")];
		}
		case "unzip":
			if (has("-l", "-t", "-p", "-v")) return [];
			return get("-d").length > 0 ? get("-d") : [cwd];
		case "rsync": {
			const dest = scan.operands.length >= 2 ? scan.operands[scan.operands.length - 1] : undefined;
			return dest === undefined ? outs : [...outs, { ...dest, remote: isRemoteSpec(dest.word) }];
		}
		default:
			return null;
	}
}

/** Flags that send something besides the URL (a body, a local file, a cookie file) or move the request elsewhere. */
const FETCH_SENDING_FLAGS: Record<"curl" | "wget", readonly string[]> = {
	curl: [
		"-d",
		"-F",
		"-T",
		"-b",
		"-x",
		"--data",
		"--data-raw",
		"--data-binary",
		"--data-ascii",
		"--data-urlencode",
		"--json",
		"--form",
		"--form-string",
		"--upload-file",
		"--cookie",
		"--proxy",
		"--resolve",
		"--connect-to",
		"--unix-socket",
		"--quote",
		"--request-target",
	],
	wget: [
		"-i",
		"-B",
		"--post-data",
		"--post-file",
		"--body-data",
		"--body-file",
		"--input-file",
		"--base",
		"--load-cookies",
		"--save-cookies",
		"-r",
		"--recursive",
		"--mirror",
		"-p",
		"--page-requisites",
		"--span-hosts",
	],
};

/**
 * curl flags that also disqualify an auto-allowed fetch: local key material
 * (`-E`, `--cert`, `--key`) and `--location-trusted` (forwards credentials to
 * redirect hosts). Together with FETCH_SENDING_FLAGS.curl this classifies every
 * curl flag that takes a value or changes where credentials go; the rest are
 * allowed. A test pins that each OUTPUT_WRITERS.curl entry is in one list or
 * the other, so a new flag can't slip in unjudged.
 */
export const CURL_FETCH_DISQUALIFIERS: readonly string[] = [
	...FETCH_SENDING_FLAGS.curl,
	"-E",
	"-Q",
	"--cert",
	"--key",
	"--location-trusted",
];

/** The lowercase host of an absolute http(s) URL word, undefined for anything else. */
export function urlHost(word: string): string | undefined {
	// strict authority: curl and WHATWG disagree on `\`, `@`, `%` and non-ASCII hosts, so only plain ones pass
	if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?([/?#]|$)/i.test(word) || /[$`\s]/.test(word)) return undefined;
	try {
		const url = new URL(word);
		return url.username === "" && url.password === "" ? url.hostname.toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Hosts whose fetch grant would make `command` read-only: the hosts of its
 * URLs not yet allowed, kept only when granting them is what removes the
 * ask (a minimal set). [] when no grant helps (it writes, uploads, runs
 * something else, or is read-only already).
 */
export function fetchGrantHosts(
	command: string,
	cwd: string | undefined,
	scratch: Scratch | undefined,
	granted: readonly string[] = [],
): string[] {
	if (isReadOnlyCommand(command, cwd, scratch, granted)) return [];
	const known = new Set(granted.map((h) => h.toLowerCase()));
	let hosts = [...new Set((command.match(/https?:\/\/[^\s'"|;&<>()]+/gi) ?? []).flatMap((url) => urlHost(url) ?? []))].filter(
		(h) => !known.has(h),
	);
	if (hosts.length === 0 || hosts.length > 5) return [];
	if (!isReadOnlyCommand(command, cwd, scratch, [...granted, ...hosts])) return [];
	for (const host of [...hosts]) {
		const without = hosts.filter((h) => h !== host);
		if (isReadOnlyCommand(command, cwd, scratch, [...granted, ...without])) hosts = without;
	}
	return hosts;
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

type TargetProblem = "unchecked" | "outside" | "protected" | "secret";

/** Devices a command may name as a target without leaving the project. */
const HARMLESS_DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

/**
 * Where the kernel lands for a path whose `..` follows links, whether or not the file exists yet. A dangling
 * link stays as it is (isProtectedPath reads where it points).
 */
function landsAt(path: string, base: string): string {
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
function targetProblem(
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
function writeProblem(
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
function reasonOf(blocker: Blocker, cwd: string | undefined, dir: string | null | undefined, scratch: Scratch | undefined): string {
	return writeProblem(blocker, cwd, dir, scratch) ?? blocker.reason;
}

/**
 * The directories each segment of a tokenized line may run in, starting from `cwd`. The first is where it runs
 * when every `cd` worked (what write targets and read-only checks are judged from); the rest follow a failed one.
 */
function segmentDirs(segments: readonly Segment[], cwd: Dir): Dir[][] {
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

/** True when one simple command is read-only. */
function isReadOnlySegment(
	segment: Segment,
	cwd: string | undefined,
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	dir?: string,
): boolean {
	return segmentBlocker(segment, cwd, scratch, false, dir, fetchHosts, gitRepos) === undefined;
}

function rootOf(segment: Segment): string | undefined {
	return stripPrefixes(segment.argv, segment.globs, false)?.argv[0];
}

/** Why the tokenizer rejected a command (see its header). */
export function unparseableReason(command: string): string {
	if (hasSubstitution(command)) return "uses command substitution (`$(…)`), which can't be checked";
	// quoted text can't trigger the remaining rejections
	const unquoted = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
	if (unquoted.includes("<")) return "reads from a heredoc or input redirect";
	if (unquoted.includes("(") || unquoted.includes(")")) return "uses a subshell or process substitution";
	if (unquoted.includes(">")) return "writes output to a file (only /dev/null or a file in the scratch dir is allowed)";
	return "can't be parsed safely (unbalanced quotes or an empty command)";
}

/** Rules that count as approval, with how the dialog names them ("allowed for this session"). */
export interface CoverSource {
	label: string;
	prefixes: readonly (readonly string[])[];
	exact: readonly (readonly string[])[];
}

/** What `approvalBreakdown` says about a command. */
export interface ApprovalBreakdown {
	/** Simple commands that still need approval, with why. `segment` is "" when the whole command is the problem (unparseable). */
	needs: { segment: string; reason: string }[];
	/** Simple commands that don't, formatted `` `cmd` (read-only) `` or `` `cmd` (allowed for this session) ``. */
	ok: string[];
}

/** Longest segment text shown in the dialog. */
export const SEGMENT_DISPLAY_LIMIT = 60;

/** A simple command as shell-ish text: words with spaces or metacharacters single-quoted. */
function segmentText(segment: Segment): string {
	const text = segment.argv.map((w) => (w === "" || /[^A-Za-z0-9_@%+=:,./~-]/.test(w) ? `'${w.replace(/'/g, "'\\''")}'` : w)).join(" ");
	return text.length > SEGMENT_DISPLAY_LIMIT ? `${text.slice(0, SEGMENT_DISPLAY_LIMIT - 1)}…` : text;
}

interface ClassifiedSegment {
	segment: Segment;
	blocker?: Blocker;
	/** The blocker's reason, naming the failing write target when that is the problem. */
	reason?: string;
	/** Label of the first source that covers it. */
	coveredBy?: string;
}

/**
 * Per simple command: its blocker (undefined = read-only) and the rule
 * source covering it. The single place read-only / covered logic is
 * combined: readOnlyBlockers, isReadOnlyCommand and approvalBreakdown all
 * use it. `problem` is set for a command that can't be analysed at all.
 */
function classifySegments(
	command: string,
	cwd: string | undefined,
	covered: readonly CoverSource[],
	scratch: Scratch | undefined,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	reads?: ReadAccess,
): { problem?: string; items: ClassifiedSegment[]; changesDirWithGit: boolean } {
	const none = { items: [], changesDirWithGit: false };
	const original = command.trim();
	if (original === "") return none;
	if (original.length > MAX_COMMAND_LENGTH) return { ...none, problem: `is longer than ${MAX_COMMAND_LENGTH} characters` };
	const trimmed = maskForAnalysis(original, scratch);
	let text = trimmed;
	let segments = tokenize(text, scratch);
	// stdin text that is only data: judged without it, and only as a whole read-only line (see dataLine)
	let fed = false;
	if (segments === null) {
		const bare = stripDataFeeds(trimmed);
		const split = bare === undefined ? null : tokenize(bare, scratch);
		if (bare === undefined || split === null || !dataLine(split) || (cwd !== undefined && hidesHazard(bare, { ...reads, cwd })))
			return { ...none, problem: unparseableReason(trimmed) };
		[text, segments, fed] = [bare, split, true];
	}
	if (segments.length === 0) return { ...none, problem: "has no command (only a comment)" };
	// coverage is judged on the git -C normalized form, like isCoveredByPrefixes
	const normalized = normalizeGitSegments(segments, cwd, gitRepos);
	const dirs = segmentDirs(segments, cwd);
	const items = segments.map((segment, k): ClassifiedSegment => {
		const [dir] = dirs[k];
		const blocker = segmentBlocker(segment, cwd, scratch, false, dir, fetchHosts, gitRepos);
		if (blocker === undefined) return { segment };
		const source = covered.find((c) => isCoveredSegment(normalized[k], c.prefixes, cwd, c.exact, scratch, dirs[k], gitRepos));
		return { segment, blocker, reason: reasonOf(blocker, cwd, dir ?? null, scratch), coveredBy: source?.label };
	});
	const changesDirWithGit = gitInOtherRepoAfterCd(segments, normalized, cwd, gitRepos);
	if (
		reads !== undefined &&
		cwd !== undefined &&
		items.some((item) => item.blocker !== undefined && rootOf(item.segment) === "cd") &&
		items.every((item) => item.blocker === undefined || item.segment.argv[0] === "cd") &&
		readsWhereItLands(text, { ...reads, cwd }, scratch)
	) {
		for (const item of items) delete item.blocker;
	}
	if (fed && (changesDirWithGit || items.some((item) => item.blocker !== undefined)))
		return { ...none, problem: unparseableReason(trimmed) };
	return { items, changesDirWithGit };
}

/** The grants that say where a command may read: with them, a `cd` out of the project can be part of a read-only line. */
export type ReadAccess = PathContext & { outsideReadsAllowed?: boolean };

/** Commands that only read, and load no config or code from the directory they run in (git, gh, npm and yarn do). */
const CWD_NEUTRAL = new Set([
	...["cat", "head", "tail", "wc", "file", "stat", "diff", "cmp", "nl", "od", "xxd", ...CHECKSUM_COMMANDS],
	...["sort", "uniq", "cut", "tr", "column", "jq", "sed", "find", "fd", "grep", "rg", "ls", "pwd", "tree", "du", "df"],
	...[
		"basename",
		"dirname",
		"realpath",
		"readlink",
		"echo",
		"printf",
		"true",
		"false",
		"test",
		"[",
		"which",
		"type",
		"uname",
		"whoami",
		"id",
		"uptime",
		"date",
	],
	...AWK_COMMANDS,
]);
/** The rtk subcommands of its own that list, search and print files. */
const RTK_FILE_READERS = new Set(["ls", "tree", "read", "grep", "rg", "find", "wc"]);

/**
 * True when every `cd` of the line surely lands in a directory this session may read, and every command after the
 * first one only reads. The line is `cd`s and commands joined by `&&`, `|`, `;` and newlines, with no `cd` in a pipe
 * and none that a failed command can skip before a `;`, so each command runs in one known directory. What a command names there must be readable too, so a link or a
 * `--flag=name` that leads elsewhere keeps asking. This only lifts the `cd` blocker of the read-only verdict:
 * rule coverage and the hazard checks never see it.
 */
function readsWhereItLands(command: string, ctx: ReadAccess & { cwd: string }, scratch: Scratch | undefined): boolean {
	const tokens = lexLine(command);
	if (tokens === null) return false;
	// the same path is judged once: a long line names few
	const judged = new Map<string, boolean>();
	const readable = (path: string): boolean => {
		const known =
			judged.get(path) ??
			(ctx.outsideReadsAllowed === true ||
				!lstatOk(path) ||
				!isOutsideCwdRead(path, ctx) ||
				(scratch !== undefined && isInsideScratch(path, scratch)));
		judged.set(path, known);
		return known;
	};
	let dir = ctx.cwd;
	let moved = false;
	let argv: string[] = [];
	let before = "";
	/** A command that may fail stands before this point of the `&&` chain; a `cd` after one may be skipped. */
	let mayStop = false;
	let skippable = false;
	for (const token of [...tokens, { op: "" }]) {
		if ("redirect" in token) continue;
		if ("word" in token) {
			argv.push(token.word);
			continue;
		}
		const { op } = token;
		if (argv.length === 0) {
			// a newline after `&&` or `|` continues it, and one may end the line
			if (op === ";" || op === "") continue;
			return false;
		}
		if (op !== "&&" && op !== "|" && op !== "" && op !== ";") return false;
		if (argv[0] === "cd") {
			const [, target = ""] = argv;
			if (argv.length !== 2 || before === "|" || op === "|" || target === "" || target.startsWith("-") || otherUserTilde(target))
				return false;
			const path = expandHome(target, homedir(), dir);
			if (/[$*?[{`]/.test(path) || climbsThroughLink(path, dir)) return false;
			dir = resolve(dir, path);
			if (!canEnter(dir) || !readable(dir)) return false;
			moved = true;
			skippable ||= mayStop;
		} else {
			if (moved && !readsOnlyThere(argv, dir, readable)) return false;
			mayStop = true;
		}
		if (op === ";") {
			if (skippable && tokens.at(-1) !== token) return false;
			mayStop = false;
		}
		argv = [];
		before = op;
	}
	return moved;
}

/** A command that behaves the same in any directory, naming nothing there that may not be read. */
function readsOnlyThere(argv: readonly string[], dir: string, readable: (path: string) => boolean): boolean {
	const stripped = stripPrefixes(
		[...argv],
		argv.map(() => false),
		true,
	);
	const [root, ...args] = canonicalize(stripped?.argv ?? []);
	if (root === undefined) return false;
	if (root === "rtk" ? !RTK_FILE_READERS.has(args.find((a) => !RTK_DISPLAY_FLAGS.test(a)) ?? "") : !CWD_NEUTRAL.has(root)) return false;
	if (NON_READING_COMMANDS.has(root)) return true;
	return args.every((arg) => {
		// the value of `--flag=name` and of `-fname` is a name too
		const names = arg.startsWith("-") ? [arg.slice(arg.indexOf("=") + 1), arg.slice(2)] : [arg];
		return names.every((name) => {
			if (name === "") return true;
			return readable(resolvePath(expandHome(name, homedir(), dir), dir));
		});
	});
}

/** The commands a line with heredoc or here-string data may hold: they read stdin as data, or not at all. */
const DATA_LINE = new Set([
	"wc",
	"cat",
	"head",
	"tail",
	"grep",
	"cut",
	"tr",
	"sort",
	"uniq",
	"echo",
	"printf",
	"cd",
	"ls",
	"pwd",
	"true",
	"false",
]);

/**
 * True when no command of the line can take a name, a pattern file or code from stdin: only DATA_LINE commands (no
 * `xargs`, shell, interpreter, `tee` or `tar`), no `--files0-from` (any abbreviation) and no `grep -f`.
 */
function dataLine(segments: readonly Segment[]): boolean {
	return segments.every((segment) => {
		const [root = "", ...args] = canonicalize(segment.argv);
		if (!DATA_LINE.has(root)) return false;
		if ((root === "wc" || root === "sort") && args.some((a) => a.startsWith("--f"))) return false;
		return !(root === "grep" && args.some((a) => /^-[^-]*f|^--fil/.test(a)));
	});
}

/**
 * The line without its here-strings and heredocs, when every one is plain data: a single-quoted here-string or one
 * without `$` and backticks, a heredoc with a quoted delimiter, or (not `<<-`) a body without `$`, backticks and
 * backslashes.
 * undefined when there is none, or the line is not read with confidence. A `<` redirect stays, so it is still refused.
 */
function stripDataFeeds(command: string): string | undefined {
	if (!command.includes("<<") || /\r/.test(command)) return undefined;
	let out = "";
	let quote = "";
	let found = false;
	const pending: Array<{ delimiter: string; stripTabs: boolean; quoted: boolean }> = [];
	let i = 0;
	while (i < command.length) {
		const ch = command[i] ?? "";
		if (quote !== "'" && (ch === "`" || (ch === "$" && command[i + 1] === "("))) return undefined;
		if (ch === "\\" && quote !== "'") {
			out += command.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (quote !== "") {
			// the hazard checks' heredoc reader does not follow quotes: a quoted `<<` would mislead it
			if (command.startsWith("<<", i)) return undefined;
			if (ch === quote) quote = "";
			out += ch;
			i++;
			continue;
		}
		// `$'…'` has its own escapes, and `${…}` may hold a `<<` that is no operator
		if (ch === "$" && (command[i + 1] === "'" || command[i + 1] === "{")) return undefined;
		if (ch === "(" || ch === ")") return undefined;
		if (ch === "'" || ch === '"') {
			quote = ch;
			out += ch;
			i++;
			continue;
		}
		if (ch === "#" && (i === 0 || " \t\n;&|".includes(command[i - 1] ?? ""))) {
			const end = command.indexOf("\n", i);
			if (command.slice(i, end === -1 ? command.length : end).includes("<<")) return undefined;
			i = end === -1 ? command.length : end;
			continue;
		}
		if (command.startsWith("<<<", i)) {
			const word = /^<<<[ \t]*('[^']*'|"[^"$`\\]*"|[^\s;&|<>()$`'"\\]+)(?=$|[\s;&|<>])/.exec(command.slice(i));
			if (word === null || word[1]?.includes("<<")) return undefined;
			out += " ";
			i += word[0].length;
			found = true;
			continue;
		}
		if (command.startsWith("<<", i)) {
			const op = /^<<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|\\([A-Za-z_]\w*)|([A-Za-z_]\w*))(?=$|[ \t\n;&|<>])/.exec(
				command.slice(i),
			);
			// as for scratch heredocs, `<<-` needs a quoted delimiter
			if (op === null || (op[1] === "-" && op[5] !== undefined)) return undefined;
			pending.push({ delimiter: op[2] ?? op[3] ?? op[4] ?? op[5] ?? "", stripTabs: op[1] === "-", quoted: op[5] === undefined });
			out += " ";
			i += op[0].length;
			found = true;
			continue;
		}
		out += ch;
		i++;
		if (ch !== "\n") continue;
		for (const { delimiter, stripTabs, quoted } of pending.splice(0)) {
			let closed = false;
			while (!closed && i < command.length) {
				const end = command.indexOf("\n", i);
				const line = command.slice(i, end === -1 ? command.length : end);
				i = end === -1 ? command.length : end + 1;
				closed = (stripTabs ? line.replace(/^\t+/, "") : line) === delimiter;
				if (!closed && (line.includes("<<<") || (!quoted && /[$`\\]/.test(line)))) return undefined;
			}
			if (!closed) return undefined;
		}
	}
	return found && quote === "" && pending.length === 0 ? out.trim() : undefined;
}

/**
 * The hazard checks read a line with a heredoc more loosely (looseUnits), so before such a line counts as
 * read-only they are asked about the line without its data too. This can only keep a line asking.
 */
function hidesHazard(bare: string, ctx: ReadAccess & { cwd: string }): boolean {
	return (
		isSecretCommand(bare, ctx) ||
		(ctx.outsideReadsAllowed !== true && outsideCwdReadPaths(bare, ctx).length > 0) ||
		secretSearchHits(bare, ctx).length > 0
	);
}

/**
 * True when a `cd`/`pushd`/`popd` is in the command and git then runs in
 * another repository (see gitRunsInOtherRepo): the case CD_GIT_REASON names.
 * git after a cd into a nested repo, outside the cwd, or an unresolvable dir;
 * a subdirectory of the same repo uses the same config and hooks (-C left
 * after normalization is gitBlocker's reason, not this one).
 */
function gitInOtherRepoAfterCd(
	segments: readonly Segment[],
	normalized: Segment[],
	cwd: string | undefined,
	gitRepos?: readonly string[],
): boolean {
	const changesDir = segments.some((s) => DIR_CHANGERS.has(basename(rootOf(s) ?? "")));
	return cwd !== undefined && changesDir && gitRunsInOtherRepo(normalized, cwd, false, gitRepos);
}

const CD_GIT_REASON =
	"`cd` into another repository or outside the working directory combined with git (that repo's config and hooks would run)";

/**
 * Which simple commands of `command` still need approval and why, and which
 * don't (read-only, or covered by one of `covered`). An unparseable command
 * is one `needs` entry with an empty segment.
 */
export function approvalBreakdown(
	command: string,
	cwd?: string,
	covered: readonly CoverSource[] = [],
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	reads?: ReadAccess,
): ApprovalBreakdown {
	const { problem, items, changesDirWithGit } = classifySegments(command, cwd, covered, scratch, fetchHosts, gitRepos, reads);
	if (problem !== undefined) return { needs: [{ segment: "", reason: problem }], ok: [] };
	const needs: ApprovalBreakdown["needs"] = [];
	const ok: string[] = [];
	for (const { segment, blocker, reason, coveredBy } of items) {
		const text = segmentText(segment);
		if (blocker !== undefined && coveredBy === undefined) {
			const why = reason ?? blocker.reason;
			if (!needs.some((n) => n.segment === text && n.reason === why)) needs.push({ segment: text, reason: why });
		} else {
			const entry = `\`${text}\` (${blocker === undefined ? "read-only" : coveredBy})`;
			if (!ok.includes(entry)) ok.push(entry);
		}
	}
	if (changesDirWithGit) needs.push({ segment: "", reason: CD_GIT_REASON });
	return { needs, ok };
}

/** How many "Already OK" entries are listed before `+N more`. */
const OK_LIMIT = 4;

/**
 * Dialog lines for a breakdown. One simple command (or an unparseable one):
 * `Why: <reason>.` Otherwise `Needs approval:` and `Already OK:` lines.
 */
export function formatBreakdown(breakdown: ApprovalBreakdown): string[] {
	const { needs, ok } = breakdown;
	if (needs.length === 0) return [];
	if (needs.length === 1 && ok.length === 0) return [`Why: ${needs[0].reason}.`];
	const lines = [`Needs approval: ${needs.map((n) => (n.segment === "" ? n.reason : `\`${n.segment}\` \u2014 ${n.reason}`)).join("; ")}`];
	if (ok.length > 0) {
		const shown = ok.slice(0, OK_LIMIT).join(", ");
		lines.push(`Already OK: ${shown}${ok.length > OK_LIMIT ? `, +${ok.length - OK_LIMIT} more` : ""}`);
	}
	return lines;
}

/**
 * Why the command isn't read-only: distinct reasons, at most `limit`
 * (empty when it is read-only). Simple commands `covered` by remembered
 * prefixes are left out, so the reasons name what still needs approval. `cwd` enables `cd <dir inside cwd>`, and
 * `reads` a `cd` to any directory that may be read when only reads follow (readsWhereItLands); a
 * `cd` that changes directory combined with git is not read-only (git
 * would run that directory's hooks/config).
 */
export function readOnlyBlockers(
	command: string,
	cwd?: string,
	limit = 3,
	covered: readonly (readonly string[])[] = [],
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	reads?: ReadAccess,
): string[] {
	const sources = covered.length === 0 ? [] : [{ label: "covered", prefixes: covered, exact: [] }];
	const { problem, items, changesDirWithGit } = classifySegments(command, cwd, sources, scratch, fetchHosts, gitRepos, reads);
	if (problem !== undefined) return [problem];
	const reasons = new Set<string>();
	for (const { blocker, reason, coveredBy } of items)
		if (blocker !== undefined && coveredBy === undefined) reasons.add(reason ?? blocker.reason);
	if (changesDirWithGit) reasons.add(CD_GIT_REASON);
	return [...reasons].slice(0, limit);
}

/** True when the command is read-only (see readOnlyBlockers). */
export function isReadOnlyCommand(
	command: string,
	cwd?: string,
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	reads?: ReadAccess,
): boolean {
	return readOnlyBlockers(command, cwd, 1, [], scratch, fetchHosts, gitRepos, reads).length === 0;
}

// ---------------------------------------------------------------------------
// Deny / ask detection
// ---------------------------------------------------------------------------

/**
 * Every simple command in `command`, prefix-stripped (loose), including
 * commands inside `sh -c '<script>'` and `eval ...`. Falls back to a loose
 * split when the tokenizer rejects the command.
 */
function scanUnits(command: string, depth = 0, remote = true): string[][] {
	const segments = command.length <= MAX_COMMAND_LENGTH ? tokenize(command) : null;
	const units: string[][] = [];
	let raw: string[][];
	if (segments !== null) {
		raw = segments.map((s) => s.argv);
	} else {
		// heredoc/here-string text is data, except when a shell reads it or bash expands substitutions in it
		const { text, feeds } = extractStdinFeeds(command);
		raw = looseUnits(text);
		if (depth < 4) for (const script of feedScripts(feeds)) units.push(...scanUnits(script, depth + 1, remote));
	}
	for (const argv of raw) {
		const unit =
			stripPrefixes(
				argv,
				argv.map(() => false),
				false,
			)?.argv ?? argv;
		if (unit.length === 0) {
			// a bare `env` (options and NAME=value words only) prints the environment: keep it as a unit
			if (basename(argv[0] ?? "") === "env") units.push(argv);
			continue;
		}
		units.push(unit);
		if (depth >= 4) continue;
		const [root, ...args] = unit;
		if (SHELLS.has(basename(root))) {
			const script = shellScript(args);
			if (script !== undefined) units.push(...scanUnits(script, depth + 1, remote));
		}
		if (root === "eval") units.push(...scanUnits(args.join(" "), depth + 1, remote));
		if (root === "rtk") units.push(...rtkInnerUnits(args, depth));
		// the command a runner or launcher runs (`exec make deploy`, `ionice sudo id`): scanned like any command
		for (const inner of runnerInner(unit, remote)) units.push(...scanUnits(inner.map(shellWord).join(" "), depth + 1, remote));
	}
	return units;
}

/**
 * Every simple command in `command` (loose-stripped; includes `sh -c`,
 * `eval`, rtk-proxied and heredoc-substituted commands). For matching user
 * ask/deny rules, which only make things stricter.
 */
export function commandUnits(command: string): string[][] {
	return scanUnits(command);
}

/**
 * Commands proxied by rtk: `rtk git push` → `git push`, `rtk proxy cmd`
 * (also err/test/summary) → `cmd`, `rtk run "<script>"` → the script's
 * commands.
 */
function rtkInnerUnits(args: string[], depth: number): string[][] {
	const rest = args.slice(args.findIndex((a) => !a.startsWith("-")));
	if (rest.length === 0 || rest[0].startsWith("-")) return [];
	const [sub, ...subArgs] = rest;
	if (sub === "run") return scanUnits(subArgs.join(" "), depth + 1);
	if (RTK_RUNNERS.has(sub)) return subArgs.length > 0 ? scanUnits(subArgs.join(" "), depth + 1) : [];
	return [rest];
}

/** Flags of find/fd after which the next word is a command they execute. */
const EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir", "-x", "-X", "--exec", "--exec-batch"]);

/**
 * Inner commands run by a command runner (`xargs git push`,
 * `find . -exec rm {} ;`). For find/fd only words after an exec flag; for
 * other runners the first two non-flag positions.
 */
function innerCommands(unit: string[]): string[][] {
	const [root, ...args] = unit;
	if (root === undefined || !COMMAND_RUNNERS.has(basename(root))) return [];
	if (root === "find" || root === "fd") {
		return args.flatMap((a, j) => (EXEC_FLAGS.has(a) && j + 1 < args.length ? [args.slice(j + 1)] : []));
	}
	const positions = args.flatMap((a, j) => (a.startsWith("-") ? [] : [j])).slice(0, 2);
	return positions.map((j) => args.slice(j)).filter((inner) => inner[0] !== root);
}

/** A command that runs another command given in its arguments: never a rememberable prefix, and never covers what it launches. */
function isRunnerName(name: string): boolean {
	return COMMAND_RUNNERS.has(name) || Object.hasOwn(RUNNER_VALUE_OPTIONS, name) || name === "builtin";
}

/** A word as one single-quoted shell word, so re-tokenizing the joined words gives the same argv. */
const shellWord = (word: string): string => `'${word.replace(/'/g, "'\\''")}'`;

/**
 * The commands a unit runs as its arguments: `script -c 'cmd'` runs `sh -c 'cmd'`;
 * a launcher in RUNNER_VALUE_OPTIONS (`ionice -c 2 cmd`, `ssh -p 22 host cmd`,
 * `busybox sh -c …`) runs the command from each word that is not one of its value
 * options; the other runners go through innerCommands.
 */
function runnerInner(unit: string[], remote = true): string[][] {
	const [root, ...args] = unit;
	const name = basename(root ?? "");
	if (name === "script") {
		const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
		return c === -1 || args[c + 1] === undefined ? [] : [["sh", "-c", args[c + 1]]];
	}
	// ssh runs its -o ProxyCommand / LocalCommand locally; the words after the host run on the remote side
	if (name === "ssh") return [...sshLocalCommands(args), ...(remote ? valueShapedInner(args, RUNNER_VALUE_OPTIONS.ssh) : [])];
	if (name === "tmux") return tmuxInner(args);
	if (name === "screen") return screenInner(args);
	if (!Object.hasOwn(RUNNER_VALUE_OPTIONS, name)) return innerCommands(unit);
	return valueShapedInner(args, RUNNER_VALUE_OPTIONS[name]);
}

/** The command from each word that is not one of the launcher's value options (`ionice -c 2 cmd`). */
function valueShapedInner(args: string[], values: readonly string[]): string[][] {
	const inner: string[][] = [];
	for (let j = 0; j < args.length; j++) {
		if (args[j].startsWith("-")) {
			if (values.includes(args[j])) j++;
			continue;
		}
		inner.push(args.slice(j));
	}
	return inner;
}

/** `ssh -o ProxyCommand=CMD` and `-o LocalCommand=CMD`: a local shell command. */
function sshLocalCommands(args: string[]): string[][] {
	const out: string[][] = [];
	for (let j = 0; j < args.length; j++) {
		let option: string | undefined;
		if (args[j] === "-o") option = args[++j];
		else if (/^-o./.test(args[j])) option = args[j].slice(2);
		const m = option === undefined ? null : /^(ProxyCommand|LocalCommand)\s*=?\s*(.+)$/i.exec(option);
		if (m !== null) out.push(["sh", "-c", m[2]]);
	}
	return out;
}

/** tmux options that take a value (the union over the commands below). */
const TMUX_VALUE_OPTIONS = ["-c", "-e", "-F", "-f", "-l", "-n", "-L", "-p", "-S", "-s", "-t", "-x", "-y"];
/** tmux commands whose trailing words are a shell command (`new -d 'cmd'`, `run-shell cmd`). */
const TMUX_COMMAND_SUBCOMMANDS = new Set(["new", "new-session", "new-window", "split-window", "respawn-pane", "run-shell", "run"]);

/** Index of the first word after the options (a value option takes the next word too). */
function skipOptionWords(words: readonly string[], values: readonly string[]): number {
	let k = 0;
	while (k < words.length && words[k].startsWith("-")) k += values.includes(words[k]) ? 2 : 1;
	return k;
}

/** tmux: the trailing command of new/split/respawn/run-shell, and the keys of send-keys (typed into a shell). */
function tmuxInner(args: string[]): string[][] {
	const s = skipOptionWords(args, TMUX_VALUE_OPTIONS);
	const sub = args[s];
	const rest = args.slice(s + 1);
	if (sub === "send-keys" || sub === "send") {
		const keys = rest.slice(skipOptionWords(rest, TMUX_VALUE_OPTIONS)).filter((w) => w !== "Enter");
		return keys.length > 0 ? [["sh", "-c", keys.join(" ")]] : [];
	}
	if (!TMUX_COMMAND_SUBCOMMANDS.has(sub ?? "")) return [];
	const k = skipOptionWords(rest, TMUX_VALUE_OPTIONS);
	return k < rest.length ? [["sh", "-c", rest.slice(k).join(" ")]] : [];
}

/** screen: the command after its options (`-dmS name cmd`; the -S, -c and -T values are skipped). */
function screenInner(args: string[]): string[][] {
	let k = 0;
	while (k < args.length && args[k].startsWith("-")) {
		if (/^-[A-Za-z]+$/.test(args[k]) && /[ScT]/.test(args[k].slice(1))) k++;
		k++;
	}
	return k < args.length ? [args.slice(k)] : [];
}

function isPrivilegedUnit(unit: string[], depth = 0): boolean {
	const root = basename(unit[0] ?? "");
	if (PRIVILEGE_COMMANDS.has(root)) return true;
	if (root === "rtk" && depth < 3) {
		const inner = rtkInnerUnits(unit.slice(1), depth).map(
			(u) =>
				stripPrefixes(
					u,
					u.map(() => false),
					false,
				)?.argv ?? u,
		);
		if (inner.some((u) => isPrivilegedUnit(u, depth + 1))) return true;
	}
	// a remote command (after the ssh host) runs under the remote account, not locally: only local commands count here
	return depth < 4 && runnerInner(unit, false).some((inner) => isPrivilegedUnit(inner, depth + 1));
}

/**
 * True when the command runs privilege escalation anywhere (sudo, su, doas,
 * pkexec, run0), including through a variable as the command when the
 * command names one (`x=sudo; $x ls`).
 */
export function isPrivilegedCommand(command: string): boolean {
	const units = scanUnits(command, 0, false);
	if (units.some(isPrivilegedUnit)) return true;
	if (!units.some((unit) => (unit[0] ?? "").startsWith("$"))) return false;
	return looseUnits(command)
		.flat()
		.some((w) => PRIVILEGE_COMMANDS.has(basename(w.replace(ASSIGNMENT, ""))));
}

export interface PathContext {
	cwd: string;
	/** Per-session scratch dir: writable in every mode, not "outside the cwd", not protected. */
	scratchDir?: string;
	/** Trusted `/tmp/pi-keeper-*` dirs are writable like the scratch dir (default and auto mode). */
	sharedScratch?: boolean;
	/** pi agent dir (~/.pi/agent); its contents are protected. */
	agentDir?: string;
	/** The session plan file; exempt from protected/outside-cwd checks. */
	planFile?: string;
	/**
	 * Set in auto only: top-level names under the OS temp dir this session created. Presence turns on the places auto
	 * writes without asking (new temp entries, the plan file and subagent reports from bash).
	 */
	tempEntries?: readonly string[];
	/** Calls whose secret ask was answered for the session (read by `evaluate`). */
	secretCalls?: readonly string[];
	/** Directories granted for running commands in ("Yes, allow running commands in <dir>/ this session"). */
	outsideRunDirs?: readonly string[];
	/** Realpaths of directories whose contents the user allowed reading for this session (outside-cwd reads only; secrets still ask). */
	outsideReadDirs?: readonly string[];
	/**
	 * Realpaths of the skill directories the model was told about (the
	 * `dirname` of each `<available_skills>` `<location>`): pi names those
	 * files as readable, so reading them is not an outside-cwd read. Secrets
	 * still ask.
	 */
	skillDirs?: readonly string[];
	/** Hosts the user allowed fetching from (session and project grants); no host is allowed by default. */
	fetchHosts?: readonly string[];
	/** Realpaths of git repository roots the user allowed git to run in from another directory (session grants, see gitRepoRootOf). */
	gitRepos?: readonly string[];
}

/**
 * `cwd` is the directory the unit runs in: the session cwd, changed by an
 * earlier `cd`/`pushd` in the same command, or undefined when that `cd`
 * can't be resolved (`cd "$X"`, `cd -`).
 */
function isDangerousUnit(unit: string[], ctx: PathContext, cwd: string | undefined, depth = 0): boolean {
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
	if (root === "find" && args.includes("-delete")) return isDangerousFindDelete(args, ctx.cwd, cwd);
	if (DANGEROUS_ROOT_PREFIXES.some((p) => root.startsWith(p))) return true;
	if (DANGEROUS_COMMANDS[root]?.(args) === true) return true;
	const pip = pipModuleArgs(root, args);
	if (pip !== undefined && DANGEROUS_COMMANDS.pip?.(pip) === true) return true;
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

// ---------------------------------------------------------------------------
// Where each command runs: the one directory model every check uses
// ---------------------------------------------------------------------------

/** A directory a command may run in; undefined when it can't be known. */
type Dir = string | undefined;

/** Commands that change the shell's directory for the rest of the command. */
const DIR_CHANGERS = new Set(["cd", "pushd", "popd"]);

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
	made: ReadonlySet<string>,
): Array<string | undefined> {
	const next = new Set<string | undefined>();
	for (const dir of dirs) {
		const changed = changedDir(root, args, dir);
		next.add(changed);
		if (changed !== undefined && !made.has(changed) && !canEnter(changed)) next.add(dir);
	}
	return capDirs([...next]);
}

/** At most MAX_POSSIBLE_DIRS different directories. The last one is where the command line started: after any number of failed `cd`s the shell is still there. */
function capDirs(dirs: readonly Dir[]): Dir[] {
	const all = [...new Set(dirs)];
	return all.length > MAX_POSSIBLE_DIRS ? [...all.slice(0, MAX_POSSIBLE_DIRS - 1), all[all.length - 1]] : all;
}

/** True when `cd` into `path` would succeed. */
function canEnter(path: string): boolean {
	try {
		accessSync(path, fsConstants.X_OK);
		return isDirectory(path);
	} catch {
		return false;
	}
}

/** Records what a `mkdir` creates, so a later `cd` into it counts as working. */
function noteMade(unit: readonly string[], dirs: ReadonlyArray<string | undefined>, made: Set<string>): void {
	if (basename(unit[0] ?? "") !== "mkdir") return;
	for (const word of unit.slice(1)) {
		if (word.startsWith("-") || /[$*?[{`]/.test(word)) continue;
		for (const dir of dirs) if (dir !== undefined) made.add(resolvePath(word, dir));
	}
}

function isDirectory(path: string): boolean {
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

/** Where the shell may be at one point of a line (the first is where it is when every `cd` worked), and what an earlier `mkdir` made. */
interface DirState {
	dirs: Dir[];
	made: Set<string>;
	/** Collects each command's redirects, when redirectPlaces asks for them. */
	opened?: Opened[];
}

/**
 * Applies one command to the state: `cd`/`pushd`/`popd` move it, `mkdir` makes a later `cd` work. Only a plain,
 * unconditional `cd` replaces the directory; any other one may not move this shell, so it only adds one.
 */
function stepDirs(unit: readonly string[], state: DirState, plain = true): void {
	const root = basename(unit[0] ?? "");
	if (!DIR_CHANGERS.has(root)) return noteMade(unit, state.dirs, state.made);
	const next = possibleDirs(root, unit.slice(1), state.dirs, state.made);
	state.dirs = plain ? next : capDirs([...next, ...state.dirs]);
}

/** Runners whose flag moves the directory they work in: `git -C d`, `make -C d`, `tar -C d`, `npm --prefix d`. */
const DIR_FLAGS: Record<string, readonly string[]> = {
	git: ["-C"],
	make: ["-C", "--directory"],
	env: ["-C", "--chdir"],
	tar: ["-C", "--directory"],
	npm: ["--prefix"],
	pnpm: ["-C", "--dir"],
	yarn: ["--cwd"],
};
/** git's global options that take the next word: `-C` after the subcommand is not a directory (`git commit -C HEAD`). */
const GIT_DIR_SCAN_VALUES = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/** The directories a command's own flags name, in the order they apply. */
function chdirValues(name: string, args: readonly string[]): Array<string | undefined> {
	const flags = Object.hasOwn(DIR_FLAGS, name) ? DIR_FLAGS[name] : undefined;
	if (flags === undefined) return [];
	const values: Array<string | undefined> = [];
	const clusters = flags.includes("-C") && name !== "git";
	for (let i = 0; i < args.length; i++) {
		const word = args[i] ?? "";
		if (word === "--") break;
		// git takes global options, and env its own, only before the command they run
		if ((name === "git" || name === "env") && !word.startsWith("-") && !(name === "env" && ASSIGNMENT.test(word))) break;
		const long = flags.find((f) => word === f || (f.startsWith("--") && word.startsWith(`${f}=`)));
		if (long !== undefined) values.push(word === long ? args[++i] : word.slice(long.length + 1));
		else if ((name === "git" && GIT_DIR_SCAN_VALUES.has(word)) || (name === "env" && (word === "-u" || word === "--unset"))) i++;
		else if (clusters && /^-[A-Za-z]*C/.test(word)) {
			// `-C<dir>` and a cluster (`-xzC dir`)
			const rest = word.slice(word.indexOf("C") + 1);
			values.push(rest !== "" ? rest : args[++i]);
		}
	}
	return values;
}

/** `dirs` moved by each `-C`-style value in turn. */
function movedBy(dirs: readonly Dir[], values: ReadonlyArray<string | undefined>): Dir[] {
	return [...new Set(values.reduce<readonly Dir[]>((from, value) => from.map((dir) => dirFrom(value, dir)), dirs))];
}

/** Where a command works: where it starts, moved by its own directory flags. */
function runsIn(unit: readonly string[], dirs: readonly Dir[]): Dir[] {
	// `rtk make -C d`, `rtk test cargo …`: the flags are those of the command rtk runs
	let from = 0;
	while (basename(unit[from] ?? "") === "rtk") {
		let at = from + 1;
		while (unit[at]?.startsWith("-") === true) at++;
		from = unit[at] === "proxy" || RTK_RUNNERS.has(unit[at] ?? "") ? at + 1 : at;
	}
	if (from > 0) unit = unit.slice(from);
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
function walkUnits(command: string, cwd: Dir): WalkedUnit[] {
	const out: WalkedUnit[] = [];
	walkScript(command, { dirs: [cwd], made: new Set() }, 0, out, true);
	const seen = new Set(out.map((walked) => JSON.stringify(walked.unit)));
	for (const unit of scanUnits(command)) {
		if (!seen.has(JSON.stringify(unit))) out.push(flatUnit(unit, cwd));
	}
	return out;
}

/** A unit judged as one of the session cwd, whatever the line around it does. */
function flatUnit(unit: string[], cwd: Dir): WalkedUnit {
	return { unit, shell: [cwd], dirs: [cwd], runs: runsIn(unit, [cwd]) };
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
	for (const script of feedScripts(feeds)) walkScript(script, { dirs: seen, made: state.made }, depth + 1, out, certain);
}

/** True when every command after `from` is joined by `&&`. */
function oneChain(steps: readonly Step[], from: number): boolean {
	let broken = false;
	let op: string | undefined;
	for (const step of steps.slice(from)) {
		if (typeof step === "string") {
			broken ||= op !== undefined && op !== "&&";
			op = undefined;
		} else if (!Array.isArray(step)) op = op === undefined || step.op !== "\n" ? step.op : op;
	}
	return !broken;
}

/** `compound`: how deep the walk is in `if`/`for`/`case` bodies, which may not run, or run again. */
function walkSteps(steps: readonly Step[], state: DirState, depth: number, out: WalkedUnit[], certain: boolean, compound: number): void {
	let before = ";";
	for (const [k, step] of steps.entries()) {
		if (Array.isArray(step)) {
			walkSteps(step, { ...state }, depth, out, certain, compound);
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
		// plain: not after `||` or `|`, not piped or sent to the background, not in a compound body, and after `&&` only
		// when all that follows is in the same chain (so it runs only if this did)
		const plain =
			certain &&
			compound === 0 &&
			before !== "||" &&
			before !== "|" &&
			after !== "|" &&
			after !== "&" &&
			(before !== "&&" || oneChain(steps, k + 1));
		if (state.opened !== undefined) {
			const targets = (lexLine(step) ?? []).flatMap((token) => ("redirect" in token ? [token.redirect] : []));
			if (targets.length > 0) state.opened.push({ targets, shell: state.dirs });
		}
		for (const argv of stepWords(step)) walkArgv(argv, state, depth, out, plain);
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
function redirectPlaces(command: string, cwd: string): Array<{ target: string; dirs: Dir[] }> | undefined {
	const tokens = command.length <= MAX_COMMAND_LENGTH ? lexLine(command) : null;
	if (
		tokens === null ||
		tokens.some((token) => ("op" in token ? /^[(){}]$/.test(token.op) : "word" in token && UNPAIRED_WORDS.has(token.word)))
	)
		return undefined;
	const opened: Opened[] = [];
	walkScript(command, { dirs: [cwd], made: new Set(), opened }, 0, [], true);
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

function walkArgv(argv: string[], state: DirState, depth: number, out: WalkedUnit[], plain: boolean): void {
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
	out.push({ unit, shell, dirs, runs });
	// `env cd d` and `! cd d` are not plain either: a launcher's `cd` does not move this shell
	plain &&= prefix.every((word) => word === "builtin" || word === "command" || word === "time" || ASSIGNMENT.test(word));
	stepDirs(unit, state, plain);
	if (depth >= 4) return;
	const [root = "", ...args] = unit;
	const child = (): DirState => ({ dirs: runs, made: state.made });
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
			for (const inner of rtkInnerUnits(args, depth))
				walkArgv(inner, DIR_CHANGERS.has(inner[0] ?? "") ? state : child(), depth + 1, out, false);
	}
	// the command a runner or launcher runs (`exec make deploy`, `ionice sudo id`)
	for (const inner of runnerInner(unit)) walkScript(inner.map(shellWord).join(" "), child(), depth + 1, out, true);
}

/**
 * True for a relative path of a place nobody knows (`cd "$X" && cat .netrc`, `cat "$X/.netrc"`, `cd ~-`) that ends
 * like a secret under home, in whole segments. Only endings that start with a dot count: `auth.json` alone does not.
 */
function endsLikeHomeSecret(word: string, dir: Dir): boolean {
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
function physicalPath(word: string, base: string): string | undefined {
	const path = expandHome(word, homedir(), base);
	if (!DOTDOT.test(path) || !climbsThroughLink(path, base)) return undefined;
	try {
		return realpathSync.native(path.startsWith("/") ? path : `${base}/${path}`);
	} catch {
		return undefined;
	}
}

/** `isSecretFile` for a word of a command that runs in `dir` (undefined = unknown: also judged from the session cwd). */
function isSecretFrom(word: string, dir: Dir, ctx: SecretContext | undefined): boolean {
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
function isDangerousRm(args: string[], projectCwd: string, cwd: string | undefined, scratchDir?: string): boolean {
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
function isDangerousFindDelete(args: string[], projectCwd: string, cwd: string | undefined): boolean {
	return findRoots(args).some((p) => {
		if (p.includes("$")) return true;
		if (cwd === undefined && !/^[/~]/.test(p)) return true;
		const resolved = resolvePath(p, cwd ?? "/");
		return isCriticalPath(resolved) || !isInside(resolved, resolve(projectCwd));
	});
}

/** Word that names a path, for protected-path detection in bash. */
function looksLikePath(word: string): boolean {
	return word.includes("/") || word.startsWith(".") || word.startsWith("~");
}

/**
 * True when the command looks dangerous (ask in default and auto):
 * DANGEROUS_COMMANDS, critical-path rm, safety-off flags, download-and-run,
 * and writes that name a protected path. Accident guard only.
 */
export function isDangerousCommand(command: string, ctx: PathContext): boolean {
	// heredoc/here-string text is data, except when a shell reads it or bash expands substitutions in it
	const { text, feeds } = extractStdinFeeds(command);
	if (feedScripts(feeds).some((script) => isDangerousCommand(script, ctx))) return true;
	const joined = joinContinuations(text);
	if (DANGEROUS_RAW_PATTERNS.some((pattern) => pattern.test(text) || pattern.test(joined))) return true;
	const units = scanUnits(command);
	for (const { unit, runs } of walkUnits(command, ctx.cwd)) {
		if (!DIR_CHANGERS.has(basename(unit[0] ?? "")) && runs.some((cwd) => isDangerousUnit(unit, ctx, cwd))) return true;
	}
	// a write command naming a protected path (`mkdir .git/hooks`, `tar -C .git`)
	if (bashWriteTargets(command, ctx, "protected").length > 0) return true;
	if (WRITE_INDICATORS.test(text)) {
		const words = units.flat().concat(looseUnits(text).flat());
		// a `..` after a link is also read as the kernel follows it (`rm link/../hooks/x`)
		const lands = (w: string): boolean =>
			DOTDOT.test(w) &&
			climbsThroughLink(expandHome(w, homedir(), ctx.cwd), ctx.cwd) &&
			isProtectedPath(landsAt(expandHome(w, homedir(), ctx.cwd), ctx.cwd), ctx);
		if (words.some((w) => looksLikePath(w) && (isProtectedPath(w, ctx) || lands(w)) && !isSubagentArtifactPath(w, ctx))) return true;
	}
	return false;
}

/**
 * True when the command names a secret file anywhere (see isSecretFile),
 * directly or through a glob that can match a .env file (`.en*`, `.e[n]v`).
 */
export function isSecretCommand(command: string, ctx?: SecretContext): boolean {
	const quoted = quotedLiteralWords(command);
	const wideGlobs = widensGlobs(command);
	// a quoted or escaped member (`.en[v\]]`) is lost when quotes are removed, so such a bracket may match anything
	const units = scanUnits(command);
	const oddBracket =
		hidesBracketMember(command) ||
		units.some(([root = "", ...args]) => (root === "eval" || SHELLS.has(basename(root))) && args.some((a) => hidesBracketMember(a)));
	// the same word in the same directory is judged once: a line with many commands names few of either
	const judged = new Map<string, boolean>();
	return (
		// every unit of the flat split is judged from the session cwd as well as wherever the walk puts it
		[...walkUnits(command, ctx?.cwd), ...units.map((unit) => flatUnit(unit, ctx?.cwd))].some(({ unit, dirs, runs }) => {
			const places = [...new Set([...dirs, ...runs])];
			const gitObject = isGitObjectRead(unit);
			const root = basename(unit[0] ?? "");
			return unit.some((word, k) => {
				// `ls -I PATTERN` (and --hide, --ignore) names a filter, not a file: the word after it is not checked
				if ((root === "ls" || root === "tree") && k > 0 && LISTING_FILTER_OPTIONS.has(unit[k - 1] ?? "")) return false;
				const inert = quoted.has(word) && isNeverGlobbed(unit, k);
				if (!quoted.has(word) && ((wideGlobs && /[*?[]/.test(word)) || (oddBracket && word.includes("[")))) return true;
				return secretCandidates(templateFilePath(word), gitObject, root).some((w) => {
					const capped = !quoted.has(w);
					return places.some((dir) => {
						const key = JSON.stringify([w, dir ?? null, capped, inert]);
						let secret = judged.get(key);
						if (secret === undefined) {
							const at = dir ?? ctx?.cwd;
							// a glob under ~ or $HOME is judged on the directory it names, like the same path without a glob
							const expanded = expandHome(w, homedir(), at);
							secret =
								isSecretFrom(w, dir, ctx) ||
								globMatchesSecretFile(expanded, capped) ||
								(!inert && globMatchesSecretOnDisk(expanded, { ...ctx, cwd: at }, capped));
							judged.set(key, secret);
						}
						return secret;
					});
				});
			});
		}) ||
		printsSecretVariable(command) ||
		dumpsEnvironment(command) ||
		printsCredentials(command, ctx)
	);
}

/**
 * Words the command passes quoted, with no unquoted glob, brace or `$` in them (`'a*b'`): the shell does not
 * expand them, so the star cap does not apply. Only top-level words are read; a word also seen unquoted counts
 * as unquoted, and a command the tokenizer rejects has none (every word is capped).
 */
function quotedLiteralWords(command: string): Set<string> {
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
function hidesBracketMember(command: string, depth = 0): boolean {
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
 * The shell is told to match more than the scanner models (`dotglob`: `*` takes `.env`; `nocaseglob`: `.EN[V]`
 * does; `GLOBIGNORE` turns dotglob on), so any unquoted glob may then match a secret.
 */
function widensGlobs(command: string): boolean {
	if (!namesWideGlobs(command)) return false;
	// what `echo` or `printf` prints sets nothing, unless a shell reads it or `printf -v` assigns it
	if (PIPE_TO_SHELL.test(command) || /[`(]/.test(command)) return true;
	const units = scanUnits(command);
	const printed = (unit: string[]): boolean => (unit[0] === "echo" || unit[0] === "printf") && !unit.some((word) => word.startsWith("-v"));
	return !units.some(printed) || units.some((unit) => !printed(unit) && namesWideGlobs(unit.join(" ")));
}

function namesWideGlobs(command: string): boolean {
	// quotes and backslashes don't change what the shell runs (`dot""glob`), so they are dropped first
	const plain = command.replace(/\\\n/g, "").replace(/['"\\]/g, "");
	return (
		/(\bshopt\b[^\n;&|]*|\s-O\s+)\b(dotglob|nocaseglob)\b/.test(plain) ||
		// set: `NAME=`, `NAME+=`, `${NAME:=x}`, or named by a builtin that assigns
		/\b(GLOBIGNORE|BASHOPTS)(\+?=|\[|:=)/.test(plain) ||
		/(\b(export|declare|typeset|local|readonly|read|mapfile|readarray|for|getopts)\b[^\n;&|]*\s|\s-v\s*)(GLOBIGNORE|BASHOPTS)\b/.test(plain)
	);
}

/** The flag after which each interpreter takes code, not a file name. */
const CODE_FLAGS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
	[/^python(3(\.\d+)?)?$/, ["-c"]],
	[/^(node|ruby|perl)$/, ["-e", "-p"]],
];

/**
 * A word that, quoted, no program expands against the disk: the code of `python3 -c`, `node -e` and friends
 * (brackets and braces there are code), and what `echo` or `printf` prints. Its name is still checked.
 */
function isNeverGlobbed(unit: readonly string[], k: number): boolean {
	const root = basename(unit[0] ?? "");
	if (k > 0 && (root === "echo" || root === "printf")) return true;
	return CODE_FLAGS.some(([name, flags]) => name.test(root) && flags.includes(unit[k - 1] ?? ""));
}

/** Options of a listing command whose next word is a filter pattern, not a file. */
const LISTING_FILTER_OPTIONS = new Set(["-I", "--hide", "--ignore"]);

/** Long options whose value is a filter pattern, not a file read (`--exclude-from` and `--ignore-file` do read their file). */
const FILTER_LONG_OPTIONS = new Set(["exclude", "exclude-dir", "ignore", "ignore-dir", "hide"]);

/** Global git options that take a value as the next word (`git -c k=v show`). */
const GIT_VALUE_GLOBALS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/**
 * The texts of one word that may name a file: the word itself, the value after `--flag=` (`--file=.env`),
 * the value after a short flag letter (`-f.env`) and every suffix of a clustered short-flag word from its
 * second letter (`-nf.env` names `f.env` and `.env`; `ls -aI.env` stops at its `I`), and, for `git show` and
 * `git cat-file`, the part after the last `:` (`HEAD:.env`, `:.env`).
 */
function secretCandidates(word: string, gitObject: boolean, root: string): string[] {
	const out = [word];
	const long = /^--([^=]*)=(.*)$/.exec(word);
	const short = long === null ? /^-([A-Za-z])(.+)$/.exec(word) : null;
	const value = long?.[2] ?? short?.[2];
	if (value !== undefined && !isFilterOption(long?.[1], short?.[1], value, root)) out.push(value);
	if (long === null && /^-[A-Za-z]{2}/.test(word)) {
		const listing = root === "ls" || root === "tree";
		const filter = listing ? word.indexOf("I") : -1;
		const end = filter > 0 ? filter : word.length;
		for (let k = 2; k < end; k++) out.push(word.slice(k));
	}
	if (gitObject && word.includes(":")) out.push(word.slice(word.lastIndexOf(":") + 1));
	return out;
}

/**
 * An option whose value is a filter, not a file it reads: the long options in FILTER_LONG_OPTIONS,
 * `-g`/`--glob`/`--iglob` with a `!` (ripgrep's negated glob), and `-I` of ls and tree.
 */
function isFilterOption(longName: string | undefined, shortLetter: string | undefined, value: string, root: string): boolean {
	if (longName !== undefined) return FILTER_LONG_OPTIONS.has(longName) || (/^i?glob$/.test(longName) && value.startsWith("!"));
	if (shortLetter === "g") return value.startsWith("!");
	return shortLetter === "I" && (root === "ls" || root === "tree");
}

/** True for `git show` and `git cat-file`, which read the object a `<rev>:<path>` word names. */
function isGitObjectRead(unit: string[]): boolean {
	if (basename(unit[0] ?? "") !== "git") return false;
	const sub = unit.slice(1).find((a, k, all) => !a.startsWith("-") && !(k > 0 && GIT_VALUE_GLOBALS.has(all[k - 1] ?? "")));
	return sub === "show" || sub === "cat-file";
}

/**
 * Copy of `command` where a `$` that single quotes or a backslash make literal
 * is replaced by U+0001, so the scanner sees no variable reference there.
 */
function maskLiteralDollars(command: string): string {
	let out = "";
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i] ?? "";
		if (inSingle) {
			if (ch === "'") inSingle = false;
			out += ch === "$" ? "\u0001" : ch;
			continue;
		}
		if (ch === "\\") {
			const next = command[i + 1];
			if (next === undefined) out += ch;
			else {
				out += `\\${next === "$" ? "\u0001" : next}`;
				i++;
			}
			continue;
		}
		if (inDouble) {
			if (ch === '"') inDouble = false;
		} else if (ch === "'") inSingle = true;
		else if (ch === '"') inDouble = true;
		out += ch;
	}
	return out;
}

/** True when echo or printf is given a credential-named variable (`$NAME`, `${NAME}`) that the shell expands. */
/** Names echo/printf must not print: credential words, passwords (`PGPASSWORD`), and PWD except the directory variables themselves. */
function isSecretPrintName(name: string): boolean {
	if (SECRET_PRINT_NAME.test(name) || /PASS(WORD|WD)/i.test(name)) return true;
	const upper = name.toUpperCase();
	return upper.includes("PWD") && upper !== "PWD" && upper !== "OLDPWD";
}

/** `jq` with the `env` or `$ENV` builtin, or awk reading ENVIRON: each prints every variable, credentials included. */
function dumpsEnvironment(command: string): boolean {
	return scanUnits(command).some(([root = "", ...args]) => {
		const name = basename(root);
		if (name === "jq") return args.some((a) => !a.startsWith("-") && /(^|[^.\w$])env\b|\$ENV\b/.test(a));
		if (AWK_COMMANDS.has(name)) return args.some((a) => /\bENVIRON\b/.test(a));
		// `env` with no command after its options and NAME=value words prints the environment
		if (name === "env") return args.every((a) => a.startsWith("-") || ASSIGNMENT.test(a));
		if (name === "printenv") return args.every((a) => a.startsWith("-")) || args.some((a) => !a.startsWith("-") && isSecretPrintName(a));
		// bare set, export -p / export, declare and typeset with -p or -x (no name): the variables and their values
		if (name === "set") return args.length === 0;
		if (name === "export") return args.every((a) => a === "-p");
		if (name === "declare" || name === "typeset") return args.every((a) => a.startsWith("-") && /[px]/.test(a));
		if (name === "compgen") return args.some((a) => a === "-e" || a === "-v");
		return false;
	});
}

/**
 * Commands that print a credential into the output the model reads: CLI token
 * printers, Kubernetes secrets with their values, `ps` with environments, and
 * `node`/`perl`/`ruby` one-liners that read the environment.
 */
function printsCredentials(command: string, ctx?: SecretContext): boolean {
	return walkUnits(command, ctx?.cwd).some(({ unit: [root = "", ...given], dirs }) => {
		const args = [...given];
		const name = basename(root) === "rtk" ? basename(args.shift() ?? "") : basename(root);
		const words = args.filter((a) => !a.startsWith("-"));
		const has = (...flags: string[]): boolean => args.some((a) => flags.includes(a.split("=")[0] ?? a));
		const pair = (first: string, second: string): boolean => words.some((word, k) => word === first && words[k + 1] === second);
		if (name === "gh") return pair("auth", "token") || (pair("auth", "status") && has("--show-token", "-t"));
		if (name === "oc" && words.includes("whoami") && has("-t", "--show-token")) return true;
		if (name === "oc" || name === "kubectl") {
			if (pair("config", "view") && has("--raw", "--flatten")) return true;
			if (pair("create", "token") || pair("sa", "get-token") || pair("serviceaccounts", "get-token")) return true;
			// OpenShift OAuth objects hold client secrets and access tokens, whatever the output format
			if (
				(words.includes("get") || words.includes("describe")) &&
				words.some((word) => /(^|[,/])oauth(clients?|accesstokens?)([.,/]|$)/i.test(word))
			)
				return true;
			const secrets = words.some(
				(word) => /^secrets?(\/|\.|,|$)/.test(word) || word.split(",").some((part) => part === "secret" || part === "secrets"),
			);
			const printsValues = args.some(
				(a, k) =>
					/^(-o|--output=?)?(yaml|json|jsonpath|go-template|template)/.test(a.replace(/^-o=?/, "")) &&
					(a.startsWith("-") || args[k - 1] === "-o" || args[k - 1] === "--output"),
			);
			return words.includes("get") && secrets && printsValues;
		}
		if (name === "gcloud")
			return (
				pair("auth", "print-access-token") ||
				pair("auth", "print-identity-token") ||
				(words.includes("secrets") && words.includes("access"))
			);
		if (name === "aws") {
			if (pair("configure", "export-credentials") || pair("sts", "get-session-token")) return true;
			return pair("configure", "get") && words.some((word) => /secret|token/i.test(word));
		}
		if (name === "git") return pair("credential", "fill");
		if (name === "yarn" || name === "pnpm")
			return pair("config", "get") && words.slice(words.indexOf("get") + 1).some((word) => SECRET_ENV_NAME.test(word));
		// BSD-style `e` shows each process's environment (`ps eww`, `ps auxe`); `-e` just lists every process
		if (name === "ps") return words.some((word) => /^[auxwfe]*e[auxwfe]*$/.test(word));
		if (/^(node|nodejs|bun|deno|perl|ruby)$/.test(name))
			return args.some(
				(a, k) =>
					/^(-e|-p|--eval|--print|eval)$/.test(args[k - 1] ?? "") &&
					(readsEnvironment(a) || dirs.some((dir) => namesSecretFile(a, dir, ctx))),
			);
		return false;
	});
}

/** A quoted path in a one-liner that is a secret file. */
function namesSecretFile(script: string, dir: Dir, ctx?: SecretContext): boolean {
	return [...script.matchAll(/(["'`])([^"'`\n]+)\1/g)].some(
		(m) => !/\s/.test(m[2] ?? "") && isSecretFrom(expandHome(m[2] ?? ""), dir, ctx),
	);
}

/** A one-liner that dumps the environment, or reads a variable whose name looks like a credential. */
function readsEnvironment(script: string): boolean {
	for (const match of script.matchAll(/process\.env|Deno\.env|Bun\.env|%ENV|\$ENV\{|\bENV\b/g)) {
		const after = script.slice(match.index + match[0].length);
		const name =
			match[0] === "$ENV{" ? /^\s*["']?([A-Za-z_][A-Za-z0-9_]*)/.exec(after) : /^(?:\.|\[\s*["'])([A-Za-z_][A-Za-z0-9_]*)/.exec(after);
		if (name === null || isSecretPrintName(name[1] ?? "")) return true;
	}
	return false;
}

/** True when `echo`, `printf`, a here-string or an unquoted heredoc is given a credential-named variable. */
function printsSecretVariable(command: string): boolean {
	const echoed = scanUnits(maskLiteralDollars(command)).some(
		([root = "", ...args]) => ["echo", "printf"].includes(basename(root)) && args.some(namesSecretVariable),
	);
	return echoed || stdinCarriesSecretVariable(command);
}

function namesSecretVariable(text: string): boolean {
	return [...text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].some((m) => isSecretPrintName(m[1] ?? ""));
}

/** The same through stdin, also on the lines a nested shell runs (`sh -c`, `eval`, `rtk run`, a heredoc fed to a shell). */
function stdinCarriesSecretVariable(command: string, depth = 0): boolean {
	if (!command.includes("<<")) return false;
	const { texts, scripts } = stdinTexts(command);
	if (texts.some(namesSecretVariable)) return true;
	if (depth >= 4) return false;
	for (const unit of scanUnits(command)) scripts.push(...nestedScripts(unit).filter((script) => script !== command));
	return [...new Set(scripts)].some((script) => stdinCarriesSecretVariable(script, depth + 1));
}

/**
 * `texts`: what bash expands and puts on a command's stdin, i.e. each here-string word and each body of a heredoc
 * with an unquoted delimiter, with a `$` that is literal there replaced by U+0001. `scripts`: what a shell reads
 * from stdin as code. Quoted text, comments and bodies are skipped, so a `<<<` written inside one is no operator.
 */
function stdinTexts(command: string): { texts: string[]; scripts: string[] } {
	const texts: string[] = [];
	const scripts: string[] = [];
	// finding the reader rescans the line, so only text that could hold a here-string of its own is asked about
	const keepScript = (script: string, at: number, after: number): void => {
		if (script.includes("<<") && isShellRead(feedConsumer(command, at), PIPE_TO_SHELL.test(restOfLine(command, after))))
			scripts.push(script);
	};
	const pending: Array<{ delimiter: string; stripTabs: boolean; expands: boolean; at: number; after: number }> = [];
	// the quoting context: code, `$(…)` or backticks (which start unquoted again) and double quotes
	const stack: Array<"code" | "(" | ")" | "`" | '"'> = ["code"];
	let i = 0;
	let wordStart = true;
	while (i < command.length) {
		const ch = command[i] ?? "";
		const top = stack[stack.length - 1];
		if (ch === "\\") {
			i += 2;
			wordStart = false;
			continue;
		}
		if (ch === "$" && command[i + 1] === "(") {
			stack.push(")");
			i += 2;
			wordStart = true;
			continue;
		}
		if (ch === "`") {
			if (top === "`") stack.pop();
			else stack.push("`");
			i++;
			wordStart = true;
			continue;
		}
		if (ch === '"') {
			if (top === '"') stack.pop();
			else stack.push('"');
			i++;
			wordStart = false;
			continue;
		}
		if (top === '"') {
			i++;
			continue;
		}
		if (ch === "'") {
			const ansi = command[i - 1] === "$";
			for (i++; i < command.length && command[i] !== "'"; i++) if (ansi && command[i] === "\\") i++;
			i++;
			wordStart = false;
			continue;
		}
		if (ch === "#" && wordStart) {
			while (i < command.length && command[i] !== "\n") i++;
			continue;
		}
		if (command.startsWith("<<<", i)) {
			const word = stdinWord(command, i + 3);
			texts.push(word.text);
			keepScript(word.raw.replace(/^(['"])([\s\S]*)\1$/, "$2"), i, word.end);
			// substitutions in the word are read again from here, so what they feed is seen too
			i += 3;
			wordStart = true;
			continue;
		}
		if (command.startsWith("<<", i)) {
			const stripTabs = command[i + 2] === "-";
			const word = stdinWord(command, i + (stripTabs ? 3 : 2));
			if (word.raw !== "")
				pending.push({ delimiter: word.raw.replace(/['"\\]/g, ""), stripTabs, expands: !/['"\\]/.test(word.raw), at: i, after: word.end });
			i = word.end;
			wordStart = false;
			continue;
		}
		if (ch === "(") stack.push("(");
		else if (ch === ")" && (top === "(" || top === ")")) stack.pop();
		i++;
		wordStart = " \t\n;&|()<>".includes(ch);
		if (ch !== "\n") continue;
		for (const { delimiter, stripTabs, expands, at, after } of pending.splice(0)) {
			const body: string[] = [];
			while (i < command.length) {
				const end = command.indexOf("\n", i);
				const line = command.slice(i, end === -1 ? command.length : end);
				i = end === -1 ? command.length : end + 1;
				if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
				body.push(line);
			}
			// quotes are plain text in a body; only a backslash makes a `$` literal
			if (expands) texts.push(body.join("\n").replace(/\\[\s\S]/g, "\u0001"));
			keepScript(body.join("\n"), at, after);
		}
	}
	return { texts, scripts };
}

/** The word after a `<<` or `<<<` operator: as written, and with its literal `$` masked. */
function stdinWord(command: string, from: number): { raw: string; text: string; end: number } {
	let start = from;
	while (command[start] === " " || command[start] === "\t") start++;
	let quote: string | undefined;
	let depth = 0;
	let end = start;
	for (; end < command.length; end++) {
		const ch = command[end] ?? "";
		if (ch === "\\" && quote !== "'") end++;
		else if (quote !== undefined) {
			if (ch === quote) quote = undefined;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "(" && (depth > 0 || command[end - 1] === "$")) depth++;
		else if (ch === ")" && depth > 0) depth--;
		else if (depth === 0 && " \t\n;&|<>()`".includes(ch)) break;
	}
	const raw = command.slice(start, end);
	return { raw, text: maskLiteralDollars(raw), end };
}

/** Commands whose arguments are not paths they read. */
const NON_READING_COMMANDS = new Set(["echo", "printf", "which", "type", "command", "true", "false"]);

/**
 * Existing paths outside the cwd that the command reads (`cat /etc/hosts`,
 * `ls ~`, `rg x ../other`, `--file=/x`, and `cd ../other && cat notes.md`).
 * Only words that look like paths (`/`, `~`, `..`) and exist on disk count,
 * so `rg '/api/v1'` doesn't.
 *
 * A `cd` target is not a read: changing directory is what the read-only
 * analysis calls a plain command, so the ask belongs to the fallback (where a
 * `cd` rule covers it) instead of the outside-reads gate, which only a
 * directory grant lifts. The commands run after the `cd` are still judged:
 * one running in a directory outside the cwd reads there whatever it names,
 * so that directory is reported for it.
 */
export function outsideCwdReadPaths(command: string, ctx: PathContext): string[] {
	const found = new Set<string>();
	const quoted = quotedLiteralWords(command);
	const outside = (path: string): boolean => isOutsideCwdRead(path, ctx);
	// every unit of the flat split is judged from the session cwd as well as wherever the walk puts it
	for (const { unit, dirs } of [...walkUnits(command, ctx.cwd), ...scanUnits(command).map((flat) => flatUnit(flat, ctx.cwd))]) {
		const [root, ...args] = unit;
		if (root === undefined) continue;
		const name = basename(root);
		if (DIR_CHANGERS.has(name)) {
			// `cd ~root` or `cd ~-` enters another account's directory: an outside read whatever follows
			const target = args.find((a) => !a.startsWith("-") || a === "-");
			if (target !== undefined && otherUserTilde(target)) found.add(target);
			continue;
		}
		if (NON_READING_COMMANDS.has(name)) continue;
		// every directory it may run in: a `cd` that may not run, or may fail, leaves the shell where it was
		for (const dir of dirs) {
			const from = dir ?? ctx.cwd;
			const moved = dir !== undefined && !isSamePath(dir, ctx.cwd, ctx.cwd);
			// the command runs outside the cwd (after a `cd`): the directory it reads in
			const away = moved && outside(dir);
			// a loop header or closing word runs nothing there: only where the line lands, as for outsideRunTargets
			if (away && (dir === dirs[0] || !CLOSING_WORDS.has(name))) found.add(dir);
			// a relative word is reported as the path it names, so a grant is offered for the right directory
			const shown = (value: string): string => (from === ctx.cwd || /^[/~]/.test(value) ? value : resolve(from, value));
			for (const typed of args) {
				const arg = templateFilePath(typed);
				const raw = arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg;
				// another account's home is outside whether or not the path exists here
				if (otherUserTilde(raw)) {
					found.add(raw);
					continue;
				}
				// $HOME is expanded first, so `$HOME/x` is judged like `~/x`; a `..` segment can climb out of the cwd anywhere in the word
				const value = expandHome(raw, homedir(), from);
				// a glob is outside when the directory above its first glob character is (`/etc/pass*`); its matches are not walked
				const globbed = /[*?[{]/.test(value) ? globDirectory(value) : undefined;
				const physical = globbed === undefined ? physicalPath(value, from) : undefined;
				if (globbed !== undefined && dir !== undefined && outside(resolvePath(globbed, dir))) found.add(shown(value));
				else if (/^(\/|~|\.\.)|(^|\/)\.\.(\/|$)/.test(value) && outside(resolvePath(value, from))) found.add(shown(value));
				else if (physical !== undefined && outside(physical)) found.add(physical);
				// a relative path or glob can still be, or match, a link that leads out
				// (a directory that is itself outside is already reported)
				else if (dir !== undefined && !away && !arg.startsWith("-")) {
					const leadsOut = (path: string): boolean => outside(resolvePath(path, dir));
					if (/[*?[{]/.test(arg)) {
						const matches = expandGlob(arg, dir, !quoted.has(arg));
						if (matches === null) found.add(shown(arg));
						else for (const match of matches) if (leadsOut(match)) found.add(shown(match));
					} else if (lstatOk(resolvePath(arg, dir)) && leadsOut(arg)) found.add(shown(arg));
				}
			}
		}
	}
	return [...found];
}

/** The directory above a glob word's first glob character (`/etc` for `/etc/pass*`, `.` for `*.py`). */
export function globDirectory(word: string): string | undefined {
	const glob = word.search(/[*?[{]/);
	if (glob === -1) return undefined;
	const slash = word.lastIndexOf("/", glob);
	return slash === -1 ? "." : slash === 0 ? "/" : word.slice(0, slash);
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

/**
 * The directory a read grant would cover for `path`: the realpath of the
 * directory itself, or of the parent for a file. Undefined when the path
 * doesn't exist, or the directory is too broad to grant ("/", the home dir
 * or one of its ancestors): those keep asking, or take the all-reads option.
 */
export function readGrantDir(path: string, cwd: string): string | undefined {
	try {
		const real = realpathSync(resolvePath(path, cwd));
		const dir = statSync(real).isDirectory() ? real : dirname(real);
		const home = realpathLoose(homedir());
		// "/", the home dir, and any ancestor of it (/home) are too broad
		if (dir === dirname(dir) || isInside(home, dir)) return undefined;
		return dir;
	} catch {
		return undefined;
	}
}

/**
 * A read outside the cwd that asks until the user allows them for the
 * session: an existing path, not the plan file, not /dev, not pi's agent dir
 * (skills and prompts are read from there; auth.json is a secret and asks
 * separately), not pi's own output files, and not inside a directory the user
 * granted (judged by realpath, so a link out of a granted dir isn't covered).
 */
export function isOutsideCwdRead(target: string, ctx: PathContext): boolean {
	if (!isOutsideCwd(target, ctx)) return false;
	const resolved = resolvePath(target, ctx.cwd);
	if (isInside(resolved, "/dev")) return false;
	if (ctx.agentDir !== undefined && isInside(resolved, resolve(ctx.agentDir))) return false;
	if (!existsSync(resolved)) return false;
	if (isInTempDir(resolved)) return false;
	if (ctx.outsideReadDirs !== undefined && ctx.outsideReadDirs.length > 0) {
		const real = realpathLoose(resolved);
		if (ctx.outsideReadDirs.some((dir) => isInside(real, dir))) return false;
	}
	if (ctx.skillDirs !== undefined && ctx.skillDirs.length > 0) {
		const real = realpathLoose(resolved);
		if (ctx.skillDirs.some((dir) => isInside(real, dir))) return false;
	}
	return true;
}

/**
 * The skill directories a system prompt names: every `<location>` of the
 * `<available_skills>` block pi adds (see `formatSkillsForPrompt` in pi), as
 * the realpath of its `dirname`. The model is told to read exactly those
 * files, so the directories holding them are not outside-cwd reads. Empty
 * when the prompt has no catalog (a child without inherited skills, a
 * parent with no skills installed).
 */
export function skillDirsFromPrompt(prompt: string): string[] {
	if (prompt === "" || !prompt.includes("<available_skills>")) return [];
	const start = prompt.indexOf("<available_skills>");
	const end = prompt.indexOf("</available_skills>", start);
	const block = end === -1 ? prompt.slice(start) : prompt.slice(start, end);
	const dirs: string[] = [];
	for (const match of block.matchAll(/<location>([\s\S]*?)<\/location>/g)) {
		const location = unescapeXmlText(match[1] ?? "").trim();
		if (location === "" || !location.startsWith("/")) continue;
		const dir = realpathLoose(dirname(location));
		if (!dirs.includes(dir)) dirs.push(dir);
	}
	return dirs;
}

/** Undo the five XML entities pi escapes in a skill's name, description and location. */
function unescapeXmlText(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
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

/** walkUnits without the directory changes themselves: one entry per command and directory it may start in. */
export function unitsWithDirs(command: string, ctx: PathContext): Array<{ unit: string[]; dir: Dir }> {
	return walkUnits(command, ctx.cwd)
		.filter(({ unit }) => !DIR_CHANGERS.has(basename(unit[0] ?? "")))
		.flatMap(({ unit, dirs }) => dirs.map((dir) => ({ unit, dir })));
}

// ---------------------------------------------------------------------------
// Places auto writes without asking
// ---------------------------------------------------------------------------

/**
 * Temp entries that are never "new": caches of code that gets loaded again (pi compiles its extensions into
 * `jiti`, so a write there can change pi-keeper itself) and other sessions' working dirs.
 */
const RESERVED_TEMP = /^(jiti|node-compile-cache|pi-.*|claude-.*)$/;

/** The top-level name under the OS temp dir that `path` is in or is; undefined outside it, or when temp holds the project. */
function tempTop(path: string, ctx: PathContext): { dir: string; name: string } | undefined {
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
function isAbsent(path: string): boolean {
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
function autoWritableWord(word: string, ctx: PathContext, dir: string | null | undefined): boolean {
	if (ctx.tempEntries === undefined || dir === null || /[$`*?[{]/.test(word)) return false;
	return isAutoWritable(resolvePath(word, dir ?? ctx.cwd), ctx);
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

// ---------------------------------------------------------------------------
// Commands run in another directory (auto mode asks)
// ---------------------------------------------------------------------------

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

const CLOSING_WORDS = new Set(["for", "select", "case", "esac", "done", "fi"]);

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
	for (const { unit, dirs, runs } of walkUnits(command, ctx.cwd)) {
		if (DIR_CHANGERS.has(basename(unit[0] ?? ""))) continue;
		// a loop header or closing word runs nothing: it is judged only where the line lands, not where a skipped `cd` could leave it
		// `make -C "$X"` goes somewhere unknown from where it starts: starting outside still counts
		const places = runs.includes(undefined) ? [...new Set([...runs, ...dirs])] : runs;
		for (const at of CLOSING_WORDS.has(unit[0] ?? "") ? places.slice(0, 1) : places) {
			if (at === undefined || isRunnableDir(at, ctx)) continue;
			// git is judged as if the repository were granted: a `log` or `status` there stays a read
			if (
				segmentBlocker({ argv: [...unit], globs: unit.map(() => false) }, ctx.cwd, scratchOf(ctx), false, at, undefined, [at]) !== undefined
			)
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
function inRunDir(word: string, ctx: PathContext, dir: string | null | undefined, orSelf = false): boolean {
	const dirs = ctx.outsideRunDirs ?? [];
	if (dirs.length === 0 || dir === null || /[$`*?[{]/.test(word)) return false;
	const real = realpathLoose(resolvePath(word, dir ?? ctx.cwd));
	return dirs.some((granted) => (orSelf || real !== granted) && isInside(real, granted));
}

// ---------------------------------------------------------------------------
// Destructive commands aimed outside the project (auto mode asks)
// ---------------------------------------------------------------------------

/** Commands that delete what their operands name. */
const REMOVERS = new Set(["rm", "rmdir", "unlink", "shred", "rimraf", "del", "del-cli"]);

/** `npx rimraf d`, `pnpm dlx rimraf d`: the package runner's words before the tool it runs. */
function pastPackageRunner(unit: readonly string[]): readonly string[] {
	const head = basename(unit[0] ?? "");
	let k = head === "npx" || head === "bunx" ? 1 : (head === "pnpm" || head === "yarn") && unit[1] === "dlx" ? 2 : 0;
	if (k === 0) return unit;
	while (k < unit.length && (unit[k] ?? "").startsWith("-")) k++;
	return unit.slice(k);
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
	let i = 0;
	for (; i < args.length && args[i].startsWith("-"); i++) {
		const a = args[i];
		const eq = a.startsWith("--") ? a.indexOf("=") : -1;
		const flag = eq === -1 ? a : a.slice(0, eq);
		const takesValue =
			flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree" || flag === "--namespace" || flag === "--exec-path";
		const value = eq !== -1 ? a.slice(eq + 1) : takesValue ? args[++i] : undefined;
		if (flag === "-C") where = value === undefined ? undefined : resolveIn(value, where);
		else if (flag === "--git-dir" || flag === "--work-tree") dirs.push(value === undefined ? undefined : resolveIn(value, where));
	}
	if (!isDestructiveGit(args[i], args.slice(i + 1))) return [];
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
function xargsFed(
	command: string,
	ctx: PathContext,
	wanted: (name: string) => boolean,
): Array<{ name: string; words: string[] | undefined; dir: string | undefined }> {
	const out: Array<{ name: string; words: string[] | undefined; dir: string | undefined }> = [];
	const tokens = command.includes("xargs") ? lexLine(command) : null;
	if (tokens === null) return out;
	let state: DirState = { dirs: [ctx.cwd], made: new Set() };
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
		if (stages.length === 1) stepDirs(stripPrefixes(stages[0] ?? [], [], false)?.argv ?? [], state);
		stages = [[]];
	};
	for (const token of tokens) {
		if ("word" in token) stages[stages.length - 1]?.push(token.word);
		else if ("op" in token) {
			if (token.op === "|" || token.op === "|&") stages.push([]);
			else flush();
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

// ---------------------------------------------------------------------------
// Searches that reach secret files
// ---------------------------------------------------------------------------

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

interface SearchScan {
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
function scanSearch(kind: SearchKind, args: readonly string[]): SearchScan {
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

/** Most `*` a glob word may have: more is not expanded or matched (its nested `.*` backtracks for too long). */
const GLOB_STAR_LIMIT = 8;

function starCount(word: string): number {
	return word.split("*").length - 1;
}

/** A glob pattern matched against a file name; null patterns match everything (fail closed). */
function globMatches(glob: string, name: string): boolean {
	return globToRegExp(glob)?.test(name) ?? true;
}

/**
 * How many "tracked by git" answers are cached (the check is one git process per file).
 */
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
function isTrackedFile(file: string): boolean {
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
 * Secret files under `root` (see isSecretFile), a bounded walk: at most
 * SEARCH_SCAN_DEPTH levels and SEARCH_SCAN_ENTRIES entries, skipping `.git`,
 * `node_modules` and the dependency/vendor directories in SEARCH_SKIP_DIRS,
 * and symlinks. `limit` is set when a bound was hit: the tree can't be ruled
 * out.
 */
function secretFilesUnder(root: string, ctx: PathContext, scan: SearchScan, upload = false): { secrets: string[]; limit: boolean } {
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
 * The walk is bounded (see secretFilesUnder); a bound hit, or a search path
 * that can't be resolved (`$DIR`, a relative path after an unresolvable
 * `cd`), fails closed. A named file (`grep -r x .env`) is secretBash's job.
 */
export function secretSearchHits(command: string, ctx: PathContext): SearchHit[] {
	const hits: SearchHit[] = [];
	const shown = (path: string): string => {
		const rel = relative(ctx.cwd, path);
		return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) ? rel : path;
	};
	const searches: Array<{ roots: Array<string | undefined>; scan: SearchScan; pipe?: boolean }> = [];
	for (const { unit, dir } of unitsWithDirs(command, ctx)) {
		const viaRtk = basename(unit[0] ?? "") === "rtk";
		let name = basename(unit[0] ?? "");
		let args = unit.slice(1);
		if (viaRtk) {
			const at = args.findIndex((a) => !RTK_DISPLAY_FLAGS.test(a));
			name = args[at] ?? "";
			args = at === -1 ? [] : args.slice(at + 1);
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
	for (const { roots, scan, pipe } of searches) {
		for (const root of roots) {
			if (root === undefined) {
				hits.push({ path: "(search path)", why: "unchecked" });
				continue;
			}
			// a committed fixture under a directory this session may read is repository content, not the user's credential
			const real = realpathLoose(resolve(root));
			const readable = isInside(real, resolve(ctx.cwd)) || (ctx.outsideReadDirs ?? []).some((dir) => isInside(real, dir));
			// a file list of a directory outside the project is not walked: it is an outside read
			if (pipe === true && !readable) {
				hits.push({ path: shown(root), why: "unchecked" });
				continue;
			}
			const { secrets, limit } = secretFilesUnder(root, ctx, scan);
			for (const secret of uncommittedSecrets(secrets, readable)) hits.push({ path: shown(secret), why: "secret" });
			if (limit && secrets.length === 0) hits.push({ path: shown(root), why: "limit" });
		}
	}
	return hits;
}

/** A token of a shell line: a word (quotes removed), an operator, or the target word of a redirection. */
type LineToken = { word: string } | { op: string } | { redirect: string };

/**
 * The tokens of a shell line as bash reads them for these checks: quotes removed, operators split out, a
 * newline as `;`, and each redirection as a `redirect` token holding its target (`2>&1` and `>&2` have none).
 * Null where the line is not read with confidence: a substitution, a process substitution, a heredoc, an
 * unterminated quote, a redirection with no target.
 */
function lexLine(command: string): LineToken[] | null {
	if (/\$\(|`|<\(|>\(|<</.test(command)) return null;
	const out: LineToken[] = [];
	let word = "";
	let started = false;
	let bare = true;
	let pendingRedirect = false;
	let pendingWrite = false;
	let failed = false;
	const flush = (): void => {
		if (!started) return;
		if (pendingRedirect) {
			if (pendingWrite) out.push({ redirect: word });
		} else out.push(bare && (word === "{" || word === "}") ? { op: word } : { word });
		pendingRedirect = false;
		pendingWrite = false;
		word = "";
		started = false;
		bare = true;
	};
	const operator = (text: string): void => {
		flush();
		if (pendingRedirect) failed = true;
		out.push({ op: text });
	};
	let i = 0;
	while (i < command.length && !failed) {
		const ch = command[i] ?? "";
		if (ch === " " || ch === "\t") {
			flush();
			i++;
			continue;
		}
		if (ch === "\n") {
			operator(";");
			i++;
			continue;
		}
		if (ch === "#" && !started) {
			while (i < command.length && command[i] !== "\n") i++;
			continue;
		}
		if (ch === "'") {
			const end = command.indexOf("'", i + 1);
			if (end === -1) return null;
			word += command.slice(i + 1, end);
			started = true;
			bare = false;
			i = end + 1;
			continue;
		}
		if (ch === '"') {
			let j = i + 1;
			while (j < command.length && command[j] !== '"') {
				const c = command[j] ?? "";
				if (c === "\\" && '$`"\\\n'.includes(command[j + 1] ?? "\u0000")) {
					if (command[j + 1] !== "\n") word += command[j + 1];
					j += 2;
					continue;
				}
				word += c;
				j++;
			}
			if (j >= command.length) return null;
			started = true;
			bare = false;
			i = j + 1;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= command.length) return null;
			if (command[i + 1] !== "\n") {
				word += command[i + 1];
				started = true;
				bare = false;
			}
			i += 2;
			continue;
		}
		if (ch === ">" || ch === "<" || (ch === "&" && command[i + 1] === ">")) {
			// a number right before the operator, with no space, is the fd it redirects (`2>`)
			if (started && bare && !pendingRedirect && /^\d+$/.test(word)) {
				word = "";
				started = false;
			} else flush();
			if (pendingRedirect) {
				failed = true;
				break;
			}
			let j = i + (ch === "&" ? 2 : 1);
			if (ch === "<" && command[j] === "<") return null;
			if (command[j] === ">" || command[j] === "|") j++;
			if (command[j] === "&") {
				// a duplication or close (`>&2`, `2>&-`) writes no file; `>&file` does
				if (/[0-9-]/.test(command[j + 1] ?? "")) {
					j++;
					while (/[0-9]/.test(command[j] ?? "")) j++;
					if (command[j] === "-") j++;
					i = j;
					continue;
				}
				j++;
			}
			pendingRedirect = true;
			pendingWrite = ch !== "<" || command[i + 1] === ">";
			i = j;
			continue;
		}
		if (ch === "|") {
			const double = command[i + 1] === "|";
			operator(double ? "||" : "|");
			i += double || command[i + 1] === "&" ? 2 : 1;
			continue;
		}
		if (ch === "&") {
			if (command[i + 1] === "&") {
				operator("&&");
				i += 2;
			} else {
				operator("&");
				i++;
			}
			continue;
		}
		if (ch === ";") {
			const double = command[i + 1] === ";";
			operator(double ? ";;" : ";");
			i += double ? 2 : 1;
			continue;
		}
		if (ch === "(" || ch === ")") {
			operator(ch);
			i++;
			continue;
		}
		word += ch;
		started = true;
		i++;
	}
	if (failed) return null;
	flush();
	return pendingRedirect ? null : out;
}

/** A simple command of a line, and the indexes of the commands whose output it reads through a pipe. */
interface LineCommand {
	argv: string[];
	feeders: number[];
}

/**
 * The simple commands of a line, in order. A command after `|` is fed by the command before it, or, when that
 * is a group `( … )` or `{ … }`, by every command of the group. Redirect targets are not words.
 */
function lineCommands(tokens: LineToken[]): LineCommand[] {
	const cmds: LineCommand[] = [];
	const groups: number[] = [];
	let argv: string[] = [];
	let feeders: number[] = [];
	let last: number[] = [];
	const finish = (): void => {
		if (argv.length === 0) return;
		cmds.push({ argv, feeders });
		last = [cmds.length - 1];
		argv = [];
	};
	for (const token of tokens) {
		if ("redirect" in token) continue;
		if ("word" in token) {
			argv.push(token.word);
			continue;
		}
		switch (token.op) {
			case "|":
				finish();
				feeders = last;
				break;
			case "(":
			case "{":
				finish();
				groups.push(cmds.length);
				break;
			case ")":
			case "}": {
				finish();
				const start = groups.pop() ?? 0;
				last = Array.from({ length: cmds.length - start }, (_, k) => start + k);
				break;
			}
			default:
				finish();
				feeders = [];
		}
	}
	finish();
	return cmds;
}

/** Commands that print their input's lines unchanged or filtered: a file list piped through them keeps its names. */
const PASS_THROUGH = new Set([
	"sort",
	"uniq",
	"head",
	"tail",
	"grep",
	"egrep",
	"fgrep",
	"sed",
	"tr",
	"cut",
	"tee",
	"awk",
	"cat",
	"rev",
	"shuf",
]);

/** Commands that print no file's text when given files (a count, a size, a type, a digest, or they change the file). */
const NON_READING = new Set([
	"echo",
	"printf",
	"wc",
	"ls",
	"stat",
	"file",
	"du",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"md5sum",
	"sha1sum",
	"sha256sum",
	"sha512sum",
	"touch",
	"mkdir",
	"rmdir",
	"rm",
	"chmod",
]);

/** Launchers stripped before a command is judged: the wrappers, and the runners of RUNNER_VALUE_OPTIONS (not ssh: its first operand is a host). */
const PIPE_WRAPPERS = new Set([
	"nice",
	"time",
	"nohup",
	"command",
	"env",
	"stdbuf",
	"timeout",
	"setsid",
	"chronic",
	...Object.keys(RUNNER_VALUE_OPTIONS).filter((name) => name !== "ssh"),
]);

/** Options of the wrappers above that take a separate value (`nice -n 5`, `timeout -s KILL 5`). */
const LAUNCHER_VALUES: Record<string, string[]> = {
	nice: ["-n", "--adjustment"],
	timeout: ["-s", "-k", "--signal", "--kill-after"],
	env: ["-u", "--unset", "-C", "--chdir"],
	stdbuf: ["-i", "-o", "-e"],
	time: ["-f", "-o"],
};

/** The command a launcher runs: its options (with their values), `NAME=value` words (env), and the positional word of timeout, chrt and taskset are dropped. */
function stripPipeWrappers(argv: string[]): string[] {
	let k = 0;
	while (k < argv.length && PIPE_WRAPPERS.has(basename(argv[k] ?? ""))) {
		const name = basename(argv[k] ?? "");
		const values = [...(LAUNCHER_VALUES[name] ?? []), ...(RUNNER_VALUE_OPTIONS[name] ?? [])];
		k++;
		let cpuGiven = false;
		while (k < argv.length) {
			const word = argv[k] ?? "";
			if (word.startsWith("-")) {
				k++;
				if (word === "-c" || word === "--cpu-list") cpuGiven = true;
				if (values.includes(word)) k++;
				continue;
			}
			if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
				k++;
				continue;
			}
			break;
		}
		// the positional word before the command: timeout's duration, chrt's priority, taskset's mask (not with -c)
		const positional = name === "timeout" || name === "chrt" || (name === "taskset" && !cpuGiven);
		if (positional && k < argv.length) k++;
	}
	return argv.slice(k);
}

/** True when a command named as the first word reads the files it is given (not in NON_READING; nothing named is the default `echo`). */
function isReadingCommand(root: string | undefined): boolean {
	return root !== undefined && !NON_READING.has(basename(root));
}

/** Short xargs options that take a value (`-I {}`, `-n 1`); `-i`, `-e`, `-l` take an attached value only. */
const XARGS_VALUE_SHORT = "ILnPsEadj";
const XARGS_LONG_VALUE = new Set(["max-args", "max-procs", "max-chars", "delimiter", "arg-file", "process-slot-var", "jobs"]);

/** The command xargs runs: its first word after xargs' own options (none: the default `echo`). */
function xargsCommand(args: string[]): string[] {
	for (let k = 0; k < args.length; k++) {
		const a = args[k] ?? "";
		if (a === "--") return args.slice(k + 1);
		if (a.startsWith("--")) {
			if (!a.includes("=") && XARGS_LONG_VALUE.has(a.slice(2))) k++;
			continue;
		}
		if (a.startsWith("-") && a.length > 1) {
			for (let c = 1; c < a.length; c++) {
				if (!XARGS_VALUE_SHORT.includes(a[c] ?? "")) continue;
				if (c === a.length - 1) k++;
				break;
			}
			continue;
		}
		return args.slice(k);
	}
	return [];
}

/** Short ls options that take a value (`-I PATTERN`, `-w N`, `-T N`), and the long ones. */
const LS_VALUE_SHORT = "IwT";
const LS_LONG_VALUE = new Set(["hide", "ignore", "width", "tabsize", "block-size", "format", "sort", "time-style", "time"]);

/** The directories an ls lists: its operands (not option values); `.` when none. */
function lsOperands(args: string[]): string[] {
	const out: string[] = [];
	let options = true;
	for (let k = 0; k < args.length; k++) {
		const a = args[k] ?? "";
		if (options && a === "--") {
			options = false;
			continue;
		}
		if (options && a.startsWith("--")) {
			if (!a.includes("=") && LS_LONG_VALUE.has(a.slice(2))) k++;
			continue;
		}
		if (options && a.startsWith("-") && a.length > 1) {
			for (let c = 1; c < a.length; c++) {
				if (!LS_VALUE_SHORT.includes(a[c] ?? "")) continue;
				if (c === a.length - 1) k++;
				break;
			}
			continue;
		}
		out.push(a);
	}
	return out.length > 0 ? out : ["."];
}

/** The roots a find walks: the paths before its expression (after -H/-L/-P), `.` when none. */
/** The start paths of a `find`, past its leading options (`-H -L -P -O<n> -D <opts>`); "." when it names none. */
function findRoots(args: readonly string[]): string[] {
	let k = 0;
	while (/^-([HLP]|D|O\d*)$/.test(args[k] ?? "")) k += args[k] === "-D" ? 2 : 1;
	const roots: string[] = [];
	for (; k < args.length && !/^[-(!]/.test(args[k] ?? ""); k++) roots.push(args[k] ?? "");
	return roots.length > 0 ? roots : ["."];
}

/** find's expression words that can keep names other than the `-name` glob: a negation, an alternative, a group, a prune. */
const FIND_COMPLEX = new Set(["!", "-not", "-o", "-or", "(", "-prune"]);
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/**
 * The walk of a find: every file under its roots, or, when its expression is a plain `-name G` / `-iname G`,
 * only the files whose name G matches (the same test as a recursive search's include).
 */
function findScan(args: string[]): SearchScan {
	const scan = treeScan();
	if (args.some((a) => FIND_COMPLEX.has(a))) return scan;
	const at = args.findIndex((a) => a === "-name" || a === "-iname");
	const glob = at === -1 ? undefined : args[at + 1];
	if (glob !== undefined) scan.includes = [args[at] === "-iname" ? caseless(glob) : glob];
	return scan;
}

/** True for `git ls-files` that lists untracked files: `--others`, or a short cluster holding `o` (`-o`, `-io`). */
function gitUntracked(args: string[]): boolean {
	return args.some((a) => a === "--others" || (/^-[A-Za-z]+$/.test(a) && a.includes("o")));
}

/** A walk of every file under the roots, with no include filter. */
function treeScan(): SearchScan {
	return { recursive: true, unrestricted: false, roots: [], includes: [], excludes: [], excludeDirs: [] };
}

/** A search over `roots` from a file list: `pipe` is set, so a root outside the project is not walked. */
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
function redirectTargets(command: string, ctx: PathContext, want: "outside" | "protected", pair = false): string[] {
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

/** A glob that matches the same names ignoring case: each letter becomes both cases (a glob with its own brackets is kept). */
function caseless(glob: string): string {
	return glob.includes("[") ? glob : glob.replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
}

// ---------------------------------------------------------------------------
// Uploads of secret files
// ---------------------------------------------------------------------------

/** Files a curl command line sends: `-d @f`, `--data-binary @f`, `--data-urlencode name@f`, `-F name=@f` / `name=<f`, `-T f`. */
function curlUploadFiles(args: readonly string[]): string[] {
	const files: string[] = [];
	const spec = OUTPUT_WRITERS.curl;
	const fromData = (v: string): void => {
		if (v.startsWith("@")) files.push(v.slice(1));
	};
	const fromUrlencode = (v: string): void => {
		const m = /^[^=@]*@(.+)$/.exec(v);
		if (m !== null) files.push(m[1]);
	};
	const fromForm = (v: string): void => {
		const m = /^[^=]*=[@<]([^;]*)/.exec(v) ?? /^[@<]([^;]*)/.exec(v);
		if (m !== null) files.push(m[1], ...m[1].split(","));
	};
	const take = (flag: string, value: string): void => {
		if (flag === "d" || /^(data|data-raw|data-binary|data-ascii|json)$/.test(flag)) fromData(value);
		else if (flag === "data-urlencode") fromUrlencode(value);
		else if (flag === "F" || flag === "form") fromForm(value);
		else if (flag === "T" || flag === "upload-file") files.push(value);
	};
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const name = (eq === -1 ? a : a.slice(0, eq)).slice(2);
			const takesValue = spec.valueLongs.includes(name) || spec.outLongs.includes(name);
			const value = eq !== -1 ? a.slice(eq + 1) : takesValue ? args[++k] : undefined;
			if (value !== undefined) take(name, value);
		} else if (a.startsWith("-") && a !== "-") {
			for (let c = 1; c < a.length; c++) {
				const ch = a[c];
				if (spec.valueFlags.includes(ch) || spec.outFlags.includes(ch)) {
					const rest = a.slice(c + 1);
					const value = rest !== "" ? rest : args[++k];
					if (value !== undefined) take(ch, value);
					break;
				}
			}
		}
	}
	return files;
}

/** Files a wget command line sends: `--post-file`, `--body-file`. */
function wgetUploadFiles(args: readonly string[]): string[] {
	const files: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const m = /^--(post-file|body-file)(?:=(.*))?$/.exec(args[k]);
		if (m === null) continue;
		const value = m[2] ?? args[++k];
		if (value !== undefined) files.push(value);
	}
	return files;
}

/**
 * Secret files (isSecretFile, or a glob that can match a .env) that a curl or
 * wget command uploads (`curl -d @.env URL`, `-F f=@key.pem`, `-T id_rsa`,
 * `wget --post-file=.env`; also through `rtk curl`). For the `secretUpload`
 * ask in every mode, auto included. Uploads of other files are untouched.
 */
export const UNCHECKED_TREE = " (too large or unreadable to check)";

export function secretUploads(command: string, ctx: PathContext): string[] {
	const found: string[] = [];
	for (const { unit, dir } of unitsWithDirs(command, ctx)) {
		const name = basename(unit[0] ?? "");
		// `scp -r . host:/x` sends whatever secret the tree holds
		if (name === "scp" && unit.slice(1).some((a) => /^-[a-zA-Z0-9]*r/.test(a)) && /^[^/]*:/.test(unit.at(-1) ?? "")) {
			for (const source of unit.slice(1, -1).filter((a) => !a.startsWith("-") && !/^[^/]*:/.test(a))) {
				const { secrets, limit } = secretFilesUnder(resolvePath(source, dir ?? ctx.cwd), ctx, scanSearch("grep", ["-r", "x"]), true);
				found.push(...secrets);
				if (limit && secrets.length === 0) found.push(`${source}${UNCHECKED_TREE}`);
			}
		}
		const files = name === "curl" ? curlUploadFiles(unit.slice(1)) : name === "wget" ? wgetUploadFiles(unit.slice(1)) : [];
		for (const file of files) {
			const path = expandHome(file);
			if (isSecretFile(path, { cwd: dir, agentDir: ctx.agentDir }) || endsLikeHomeSecret(path, dir) || globMatchesSecretFile(path))
				found.push(file);
		}
	}
	return found;
}

const SECRET_FILE_SAMPLES = [".env", ".env.local", ".env.development", ".env.production", ".env.test"];

/** A glob whose basename can match a .env file. Leading `*`/`?`/`[` never match dotfiles. */
function globMatchesSecretFile(word: string, capped = true): boolean {
	// too many stars to check: it may match anything, a secret included
	if (capped && starCount(word) > GLOB_STAR_LIMIT) return true;
	const name = basename(word);
	if (!name.startsWith(".") || !/[*?[]/.test(name)) return false;
	const pattern = globToRegExp(name, capped);
	return pattern === null || SECRET_FILE_SAMPLES.some((sample) => pattern.test(sample));
}

/** Most files a glob operand may match before it is no longer checked one by one. */
const GLOB_EXPANSION_LIMIT = 2000;

/** `a{b,c}d` as `abd`, `acd`; a word without a valid comma list stays as it is. Null past 256 alternatives. */
function braceAlternatives(word: string, depth = 0): string[] | null {
	const open = word.indexOf("{");
	if (open === -1 || depth > 4) return [word];
	let level = 0;
	let close = -1;
	const commas: number[] = [];
	for (let i = open; i < word.length; i++) {
		const ch = word[i];
		if (ch === "{") level++;
		else if (ch === "}" && --level === 0) {
			close = i;
			break;
		} else if (ch === "," && level === 1) commas.push(i);
	}
	if (close === -1 || commas.length === 0) return [word];
	const bounds = [open, ...commas, close];
	const out: string[] = [];
	for (let k = 0; k < bounds.length - 1; k++) {
		const part = braceAlternatives(word.slice(0, open) + word.slice(bounds[k] + 1, bounds[k + 1]) + word.slice(close + 1), depth + 1);
		if (part === null) return null;
		out.push(...part);
		if (out.length > 256) return null;
	}
	return out;
}

/**
 * The files an unquoted glob operand names, as the shell expands it against
 * `cwd`: `*`, `?` and `[...]` match within one path segment, a leading dot only
 * matches a pattern that starts with a dot, and `{a,b}` expands first. Names
 * that do not exist are not returned (the shell passes the word through then).
 * Null when more than GLOB_EXPANSION_LIMIT names would be read, so the caller
 * can fail closed.
 */
function expandGlob(word: string, cwd: string, capped = true): string[] | null {
	if (capped && starCount(word) > GLOB_STAR_LIMIT) return null;
	const alternatives = braceAlternatives(word);
	if (alternatives === null) return null;
	const found: string[] = [];
	let visited = 0;
	for (const alternative of alternatives) {
		let paths = [alternative.startsWith("/") ? "/" : ""];
		for (const segment of alternative.split("/").filter((part) => part !== "")) {
			const next: string[] = [];
			const joined = (base: string, name: string): string => (base === "" ? name : base === "/" ? `/${name}` : `${base}/${name}`);
			if (!/[*?[]/.test(segment)) {
				for (const base of paths) next.push(joined(base, segment));
			} else {
				const pattern = globToRegExp(segment, capped);
				if (pattern === null) return null;
				for (const base of paths) {
					let names: string[];
					try {
						names = readdirSync(resolve(cwd, base === "" ? "." : base));
					} catch {
						continue;
					}
					visited += names.length;
					if (visited > GLOB_EXPANSION_LIMIT) return null;
					for (const name of names)
						if ((!name.startsWith(".") || segment.startsWith(".")) && pattern.test(name)) next.push(joined(base, name));
				}
			}
			paths = next;
		}
		found.push(...paths.filter((path) => lstatOk(resolve(cwd, path))));
	}
	return found;
}

/** True when `path` exists as a link, even a dangling one (existsSync follows it). */
function lstatOk(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * True when an unquoted glob operand matches a secret file, or a link to one,
 * by looking at the directory: `conf/*` holding an `id_rsa` is a secret read
 * that no pattern on the word can show. Unreadable by the limit counts as one.
 */
function globMatchesSecretOnDisk(word: string, ctx: SecretContext | undefined, capped = true): boolean {
	if (ctx?.cwd === undefined || !/[*?[{]/.test(word) || word.startsWith("-")) return false;
	const matches = expandGlob(word, ctx.cwd, capped);
	return matches === null || matches.some((match) => isSecretFile(match, ctx));
}

/**
 * The bracket expression opening at `glob[start]`: its regex and the index of its `]`; undefined when it is not
 * closed (the `[` is then a literal). A `]` first (also after `!` or `^`) is a member. A form with no exact
 * regex (`[:class:]`, `[=e=]`, `[.e.]`, a backslash, a backwards range) matches any one character: wider than
 * the shell, never narrower.
 */
function bracketAt(glob: string, start: number): { source: string; end: number } | undefined {
	let i = start + 1;
	const negated = glob[i] === "!" || glob[i] === "^";
	if (negated) i++;
	const literal = (ch: string): string => (/[\\\]\[^-]/.test(ch) ? `\\${ch}` : ch);
	const first = i;
	let members = "";
	let any = false;
	while (i < glob.length && (glob[i] !== "]" || i === first)) {
		const ch = glob[i] as string;
		const kind = glob[i + 1] ?? "";
		if (ch === "[" && kind !== "" && ":=.".includes(kind)) {
			const close = glob.indexOf(`${kind}]`, i + 2);
			if (close !== -1) {
				any = true;
				i = close + 2;
				continue;
			}
		}
		const high = glob[i + 1] === "-" && glob[i + 2] !== "]" ? glob[i + 2] : undefined;
		if (ch === "\\" || high === "\\" || high === "[" || (high !== undefined && high < ch)) any = true;
		if (high === undefined) {
			members += literal(ch);
			i++;
		} else {
			members += `${literal(ch)}-${literal(high)}`;
			i += 3;
		}
	}
	if (glob[i] !== "]") return undefined;
	return { source: any ? "." : `[${negated ? "^" : ""}${members}]`, end: i };
}

/** `glob` matches `name` for certain: for exclusions, where a wider reading would skip a file the search reads. */
function surelyMatches(glob: string, name: string): boolean {
	for (let i = 0; i < glob.length; i++) {
		if (glob[i] !== "[") continue;
		const bracket = bracketAt(glob, i);
		if (bracket === undefined) continue;
		if (bracket.source === ".") return false;
		i = bracket.end;
	}
	return globToRegExp(glob)?.test(name) ?? false;
}

function globToRegExp(glob: string, capped = true): RegExp | null {
	if (capped && starCount(glob) > GLOB_STAR_LIMIT) return null;
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		// a run of stars is one `.*`: each extra one only adds backtracking
		if (ch === "*") {
			if (glob[i - 1] !== "*") source += ".*";
		} else if (ch === "?") source += ".";
		else {
			const bracket = ch === "[" ? bracketAt(glob, i) : undefined;
			if (bracket === undefined) source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
			else {
				source += bracket.source;
				i = bracket.end;
			}
		}
	}
	try {
		return new RegExp(`^${source}$`);
	} catch {
		return null;
	}
}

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

/** A removal (`rm`, `git rm`, `rtk proxy rm`): always asks, never remembered. */
function isRemoval(command: string[]): boolean {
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
 * True when a git (or `rtk git`) command runs after a `cd` into another
 * directory that is outside the cwd, can't be resolved, or sits in a nested
 * repo: that repo's hooks and config (fsmonitor) would run. A `cd` into a
 * plain subdirectory of the same repo is fine.
 */
function gitRunsInOtherRepo(segments: Segment[], cwd: string, checkRepoFlags = true, gitRepos?: readonly string[]): boolean {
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
 * True when git run in `dir` would use another repository than the one at
 * `cwd` (crossesRepoBoundary) and that repository is not granted for the
 * session (gitRepos, realpaths of repo roots from gitRepoRootOf).
 */
function foreignGitDir(dir: string, cwd: string, gitRepos?: readonly string[]): boolean {
	return crossesRepoBoundary(dir, cwd) && !inGrantedRepo(dir, gitRepos);
}

/** True when `dir` belongs to a git repo the user granted for the session (its repo root is in gitRepos). */
function inGrantedRepo(dir: string, gitRepos?: readonly string[]): boolean {
	if (gitRepos === undefined || gitRepos.length === 0) return false;
	const root = gitRepoRootOf(dir);
	return root !== undefined && gitRepos.includes(root);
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

/**
 * True when running git in `dir` would use a different repo than the one at
 * `cwd`: `dir` is outside `cwd`, or it or an ancestor strictly below `cwd`
 * has a `.git` entry (directory, or file for worktrees/submodules). Symlinks
 * are resolved. Reusable for `git -C <dir>`.
 */
export function crossesRepoBoundary(dir: string, cwd: string): boolean {
	const root = realpathLoose(resolve(cwd));
	let current = realpathLoose(resolve(cwd, dir));
	if (!isInside(current, root)) return true;
	while (current !== root) {
		if (existsSync(join(current, ".git"))) return true;
		const parent = dirname(current);
		if (parent === current) return true; // defensive: never reached the root
		current = parent;
	}
	return false;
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

/** Git globals that only change display or locking; the rest of the list is deliberately tiny. */
const GIT_HARMLESS_FLAGS = new Set(["--no-pager", "--no-optional-locks"]);

/**
 * Index where the subcommand starts when `git [-C <dir>]… [harmless flags]
 * <sub> …` can be treated as `git <sub> …`: the only globals are `-C <dir>`
 * (repeatable, relative to `dir`) and GIT_HARMLESS_FLAGS, and the final
 * directory is inside the cwd and not in a nested repo. Never for `-c`,
 * `--git-dir`, `--work-tree`, `--exec-path`, `--namespace`, `--config-env`.
 */
function gitSubcommandStart(
	argv: readonly string[],
	globs: readonly boolean[],
	dir: string | undefined,
	cwd: string | undefined,
	gitRepos?: readonly string[],
): number | undefined {
	if (basename(argv[0] ?? "") !== "git") return undefined;
	let i = 1;
	let target = dir;
	while (i < argv.length && argv[i].startsWith("-")) {
		if (GIT_HARMLESS_FLAGS.has(argv[i])) {
			i++;
		} else if (argv[i] === "-C") {
			const value = argv[i + 1];
			if (value === undefined || globs[i + 1] === true || value.includes("$") || target === undefined) return undefined; // quoted "$D" still expands
			target = resolvePath(value, target);
			i += 2;
		} else return undefined;
	}
	if (i === 1 || i >= argv.length) return undefined; // nothing to normalize, or no subcommand left
	if (target !== dir && (cwd === undefined || foreignGitDir(target ?? "", cwd, gitRepos))) return undefined;
	return i;
}

/**
 * Rewrites `git -C <dir> <sub>` segments (also `rtk git -C …`) to `git <sub>`
 * where gitSubcommandStart allows it, tracking `cd` like gitRunsInOtherRepo,
 * so prefixes and coverage treat them as the plain command.
 */
function normalizeGitSegments(segments: Segment[], cwd: string | undefined, gitRepos?: readonly string[]): Segment[] {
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
 * True when every directory the command may work in is known and part of the project, the scratch dir or, for git,
 * a granted repository: where a remembered or project rule applies. A `cd` runs nothing, so it is not asked.
 */
function runsAtHome(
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
	return runsIn(argv, dirs).every((at) => home(at) && files.every((file) => file === "-" || home(dirFrom(file, at))));
}

/** Flags that name the file a command takes its instructions from. */
const PROJECT_FILE_FLAGS: Record<string, readonly string[]> = {
	make: ["-f", "--file", "--makefile"],
	gmake: ["-f", "--file", "--makefile"],
	cargo: ["--manifest-path"],
};

function projectFiles(name: string, args: readonly string[]): string[] {
	const flags = Object.hasOwn(PROJECT_FILE_FLAGS, name) ? PROJECT_FILE_FLAGS[name] : [];
	return args.flatMap((word, i) => {
		const flag = flags.find((f) => word === f || (f.startsWith("--") ? word.startsWith(`${f}=`) : word.startsWith(f)));
		if (flag === undefined) return [];
		const value = word === flag ? args[i + 1] : word.slice(flag.length + (flag.startsWith("--") ? 1 : 0));
		return value === undefined ? [] : [value];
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
function isCoveredSegment(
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

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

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
	// `~<current user>` is the home dir and `~+` the cwd; any other `~name` or `~-` is another account's
	// directory, so it becomes an absolute path (never inside a project) and is judged as outside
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
function otherUserTilde(word: string): boolean {
	const tilde = /^~([^/]*)(?=\/|$)/.exec(word);
	const name = tilde?.[1] ?? "";
	return tilde !== null && name !== "" && name !== "+" && name !== currentUser();
}

export function resolvePath(path: string, cwd: string): string {
	return resolve(cwd, expandHome(path, homedir(), cwd));
}

function isInside(path: string, dir: string): boolean {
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

/** The scratch allowance of a context. */
export function scratchOf(ctx: { cwd: string; scratchDir?: string; sharedScratch?: boolean }): Scratch | undefined {
	// a session whose project is itself under a `pi-keeper-*` dir shares none: its files are a project, not scratch
	return ctx.sharedScratch === true && !isKeeperTempPath(ctx.cwd) ? { own: ctx.scratchDir, shared: true } : ctx.scratchDir;
}

function ownScratch(scratch: Scratch | undefined): string | undefined {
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
function hasSecondName(path: string): boolean {
	try {
		const st = lstatSync(path);
		return !st.isDirectory() && st.nlink > 1;
	} catch {
		return false;
	}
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

/** True when any simple command of `command` (also inside `sh -c`, behind rtk or a package manager) removes things: `rm`, `git rm`, `docker rmi`, `pip uninstall`, ... */
export function hasRemoval(command: string): boolean {
	return scanUnits(command).some((unit) => isRemoval(unit));
}

/** Inside the session's own scratch dir, and not the dir itself: what a removal may name unasked. */
function isStrictlyInsideScratch(path: string, scratch: Scratch): boolean {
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
function isInProject(path: string, cwd: string): boolean {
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
