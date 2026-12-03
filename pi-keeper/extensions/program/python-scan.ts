/** Finds inline python in a command. */

import { PROBLEMS, Refusal } from "./limits.ts";

/** Expanding `command` substitutes only shell variables and loops: no python script or `<` input is rewritten. */
export function isPlainShell(command: string): boolean {
	if (command.includes("<")) return false;
	try {
		return scanPython(command).length === 0 && !FILE_RUN.test(command);
	} catch {
		return false;
	}
}

export interface PySegment {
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
	/** `sys.argv[0]` as python sets it: `-c`, `-`, or empty for a script on stdin without `-`. */
	argv0: string;
	/** `cat > file <<'D'`: `script` is what it writes, and `tail` (with the redirect) stays in the text. */
	writes?: true;
}

/** Commands that stand for a script while loops and variables are expanded, so its arguments are literal when it is analyzed. */
export const PLACE_RUN = "pk-python-";

export const PLACE_WRITE = "pk-write-";

/** A python run of a script file, loosely: only then are `cat > file` heredocs read as scripts. */
export const FILE_RUN = /(?:^|[\s;&|])(?:[A-Za-z0-9_.\/-]*\/)?python(?:3(?:\.[0-9]+)?)?(?:[ \t]+-[uBIEsSq]+)*[ \t]+[^\s<>|;&-]/;

export const MAX_SCRIPT_BYTES = 256 * 1024;

const PY_SEPARATORS = " \t\n;&|";

/** `python3`, `python`, `python3.N`, or an absolute path ending in one of them. */
const PY_INTERPRETER = /^(?:python3?|python3\.[0-9]+|\/[A-Za-z0-9_./-]+\/python(?:3(?:\.[0-9]+)?)?)$/;

export const PY_FLAG = /^-[uBIEsSq]+$/;

/** Characters that could move the start of a heredoc body or bind a redirect to python. */
const PY_TAIL_FORBIDDEN = /['"\\#$`<]/;

const PY_REDIRECTS = ["2>&1", "2>/dev/null"];

/** The only pipeline a piped `-c` script may print into: its effect program says nothing about what it prints. */
export const PY_PIPED_ON = /^(?:\|[ \t]*(?:head|tail)(?:[ \t]+-(?:[nc][ \t]*)?[0-9]+)?[ \t]*)*(?=$|\n|;|&&|\|\|)/;

/** Output that would reach a command through a substitution or the end of a compound command. */
const PY_CAPTURED = /\$\(|`|[<>]\(|\b(?:done|fi|esac)\b[^;\n]*\|/;

export function isInterpreterWord(word: string): boolean {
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
	/** A `-` names stdin: it is then `sys.argv[0]`. */
	dash: boolean;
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
		if (w.word === "-c") return { form: "c", dash: false, end: w.end };
		if (w.word === "-") return { form: "stdin", dash: true, end: w.end };
		return { form: "stdin", dash: false, end: k };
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
	return {
		start: i,
		end: body.end,
		script: body.script,
		tail,
		argv0: args.dash ? "-" : "",
		...(w.word === "python3" ? {} : { interpreter: w.word }),
	};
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
			argv0: "-c",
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
	return { start: i, end: body.end, script: body.script, tail, argv0: args.dash ? "-" : "", ...interpreter };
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
	return { start: i, end: body.end, script: body.script, tail: ` ${redirect}${rest}`, argv0: "", writes: true };
}

/** The supported python segments of `text`, found with a quote-aware scan. Anything the scan misses stays in the text and meets the other checks. */
export function scanPython(text: string): PySegment[] {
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
