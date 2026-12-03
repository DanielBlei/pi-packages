/** Prefix stripping, canonical form and commit-message heredocs. */

import { basename } from "node:path";
import { RTK_PROXY_COMMANDS, SAFE_ENV_PREFIXES, SAFE_ENV_VARS, WRAPPERS } from "../modes/command-names.ts";
import { canonicalize, type Scratch, type Segment } from "./paths.ts";
import {
	HEREDOC,
	HERESTRING,
	PIPE_TO_SHELL,
	continuesAt,
	joinContinuations,
	logicalLineEnd,
	looseUnits,
	restOfLine,
	type StdinFeed,
} from "./tokenizer.ts";

/** The root of the command that reads a heredoc or here-string whose operator is at `index`. */
export function feedConsumer(text: string, index: number): string | undefined {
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
export function extractStdinFeeds(command: string): { text: string; feeds: StdinFeed[] } {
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

// ---------------------------------------------------------------------------
// Prefix stripping (env assignments, wrappers)
// ---------------------------------------------------------------------------

export const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

/** Reserved words that can precede a command (stripped in loose mode). */
const SHELL_KEYWORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until"]);

export function isSafeEnvVar(name: string): boolean {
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
export function stripPrefixes(argv: string[], globs: boolean[], strict: boolean): Segment | null {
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

/** The script of `sh -c`: the first operand, since options may follow -c (`bash -c -- 'x'`). */
export function shellScript(args: readonly string[]): string | undefined {
	const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
	if (c === -1) return undefined;
	let s = c + 1;
	while (s < args.length && /^[-+]/.test(args[s])) {
		if (args[s] === "-o" || args[s] === "+o") s++;
		s++;
	}
	return args[s];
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
export function maskForAnalysis(command: string, scratch: Scratch | undefined): string {
	return maskScratchHeredocs(maskCommitHeredocs(command), scratch);
}
