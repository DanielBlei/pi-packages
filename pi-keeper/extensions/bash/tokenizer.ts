import { lstatSync } from "node:fs";
import { SHELLS } from "../modes/command-names.ts";
import { isInsideScratch, type Scratch, type Segment } from "./paths.ts";

/** Commands that run nothing of the text they are given. */
const TEXT_ONLY = /^(?:rtk[ \t]+)?(?:echo|printf|e?grep|fgrep|cat|head|tail|wc|ls|cut|tr)(?=[ \t]|$)/;

/**
 * True when every command of `text` only prints or searches, so an escaped `$(` in an argument stays text. Anything
 * else may hand it to a shell (`npm exec -c`, `trap`, `git -c alias.x=!…`). Read loosely: a shape it does not know is not one.
 */
function textOnly(text: string): boolean {
	// `${x@P}`, `${!x}` and `printf -v` evaluate what a variable holds
	if (text.includes("${") || /\bprintf\b[^\n]*\s-v/.test(text)) return false;
	const bare = text.replace(/'[^']*'|"(?:[^"\\]|\\[^])*"/g, "q");
	if (/[(){}<#\\'"`]/.test(bare.replace(/\\[^]/g, "q"))) return false;
	return bare
		.split(/[;&|\n]+/)
		.map((unit) => unit.trim())
		.every((unit) => unit === "" || TEXT_ONLY.test(unit) || /^[A-Za-z_][A-Za-z0-9_]*=[^\s]*$/.test(unit));
}

/**
 * True when the text holds a `$(` or backtick that something may run. A quoted one counts: `sh -c`, `eval` and the
 * like run it, and bash joins a continued line first (`$\⏎(`). After an odd number of backslashes bash passes it on as
 * text, so it counts unless every command of the line is one that runs no text.
 */
export function hasSubstitution(text: string): boolean {
	const found = [...text.matchAll(/(\\*)(?:\$(?:\\\n)*\(|`)/g)].map((m) => (m[1] as string).length % 2 === 0);
	return found.includes(true) || (found.length > 0 && !textOnly(text));
}

/** Inside double quotes a backslash escapes only these; before anything else bash keeps it. */
export function escapedInDouble(next: string | undefined): boolean {
	return next !== undefined && '$`"\\\n'.includes(next) && next !== "";
}

/**
 * Split a command into simple commands. Null (fail closed) for what can't be split with confidence: a substitution,
 * `<`, parentheses, an unterminated quote, an empty sub-command, or a redirect to a file other than /dev/null or a
 * literal scratch path.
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
export const DOTDOT = /(^|\/)\.\.(\/|$)/;

/**
 * True when some `..` of a shell word cancels a symlink. The kernel follows the link before it climbs, so
 * resolving the text lands elsewhere: such a word is never a scratch path. `base` places a relative word.
 */
export function climbsThroughLink(word: string, base: string): boolean {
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
export function looseUnits(command: string): string[][] {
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
export function joinContinuations(text: string): string {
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
export interface StdinFeed {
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

export const HERESTRING = /<<<\s*('[^']*'|"(?:[^"\\]|\\.)*"|(?:\$\([^)]*\)|[^\s;&|)])+)/g;

// Delimiter word: any quote or backslash in it makes the body literal
export const HEREDOC = /<<(-?)[ \t]*((?:\\|['"])?[A-Za-z_][^\s;&|<>()]*)/;

export const PIPE_TO_SHELL = /\|&?\s*(\S*\/)?(ba|z|da|k|fi)?sh\b/;

/**
 * True when the line text[from, end) ends in a backslash that bash reads as a
 * continuation: unescaped, outside single quotes, outside a `#` comment, and
 * not inside an unterminated quote. Scans from `from` so quotes and comments
 * begun earlier on the logical line count.
 */
export function continuesAt(text: string, from: number, end: number): boolean {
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
export function logicalLineEnd(text: string, from: number): number {
	for (let end = text.indexOf("\n", from); end !== -1; end = text.indexOf("\n", end + 1)) {
		if (!continuesAt(text, from, end)) return end;
	}
	return -1;
}

/** Rest of the line from `index`, without the following heredoc body. */
export function restOfLine(text: string, index: number): string {
	const end = text.indexOf("\n", index);
	return text.slice(index, end === -1 ? text.length : end);
}

/**
 * Bodies of the `$(…)` and backtick substitutions in text that bash
 * expands. Escaped openers are literal. Fails closed: an unterminated
 * substitution runs to the end of the text, so words in it are still seen.
 * Nested substitutions stay inside their parent's script (callers recurse).
 */
export function substitutionScripts(text: string): string[] {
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

export function isShellRead(consumer: string | undefined, pipedToShell: boolean): boolean {
	return pipedToShell || (consumer !== undefined && SHELLS.has(consumer));
}

/**
 * Scripts that run as commands: feeds a shell reads (fed to a shell
 * directly, or through a pipe: `cat <<EOF | bash`), plus the substitutions
 * in feeds bash expands (`cat <<EOF` with `$(sudo id)` in the body). Quoted
 * heredoc bodies read by anything else are data.
 */
export function feedScripts(feeds: StdinFeed[]): string[] {
	return feeds.flatMap((f) => {
		const shellRead = isShellRead(f.consumer, f.pipedToShell);
		return [...(shellRead ? [f.script] : []), ...(f.expands ? substitutionScripts(f.script) : [])];
	});
}
