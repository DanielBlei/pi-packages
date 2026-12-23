/**
 * Reads one shell line for `unless-ran` (docs/adr/0002-rules-and-evidence.md, RB-4 and RB-5): its tokens, and
 * the command a launcher runs. Small on purpose. What it does not know stays in front of the command, so the
 * command is no evidence and the rule fires (BASE-2).
 */

import { basename } from "node:path";

/** A token of a shell line: a word (quotes removed), an operator, or the target word of a redirection. */
export type LineToken = { word: string } | { op: string } | { redirect: string };

/**
 * The tokens of a shell line as bash reads them for these checks: quotes removed, operators split out, a
 * newline as `;`, and each redirection as a `redirect` token holding its target (`2>&1` and `>&2` have none).
 * Null where the line is not read with confidence: a substitution, a process substitution, a heredoc, an
 * unterminated quote, a redirection with no target.
 */
export function lexLine(command: string): LineToken[] | null {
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

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Words that can stand before a command without running it differently. */
const LEADING_WORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until", "exec", "builtin", "noglob"]);

/** Launchers, with their options that take the next word as a value. */
const LAUNCHERS: Readonly<Record<string, readonly string[]>> = {
	command: [],
	env: ["-u", "--unset", "-C", "--chdir"],
	nice: ["-n", "--adjustment"],
	nohup: [],
	setsid: [],
	stdbuf: ["-i", "-o", "-e"],
	time: ["-f", "-o"],
	timeout: ["-s", "-k", "--signal", "--kill-after"],
	xargs: ["-n", "-L", "-P", "-I", "-d", "-s", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file"],
};

/** What rtk passes on unchanged. Any other subcommand (`rtk err`, `rtk test`) is rtk's own, and its exit code is not known. */
const RTK_PASSED_ON = new Set(
	(
		"git gh glab gt aws psql npm npx docker kubectl dotnet cargo go golangci-lint pip pytest ruff mypy tsc rake " +
		"rubocop rspec jest vitest playwright prisma curl"
	).split(" "),
);
const RTK_DISPLAY_FLAG = /^(-v{1,3}|--verbose|--ultra-compact)$/;

/** `words` without the launcher in front, or `undefined` when none is. */
function withoutLauncher(words: readonly string[]): string[] | undefined {
	const name = basename(words[0] ?? "");
	if (ASSIGNMENT.test(words[0] ?? "") || LEADING_WORDS.has(words[0] ?? "")) return words.slice(1);
	let at = 1;
	if (name === "rtk") {
		while (RTK_DISPLAY_FLAG.test(words[at] ?? "")) at++;
		if (words[at] === "proxy" && words.length > at + 1) return words.slice(at + 1);
		return RTK_PASSED_ON.has(words[at] ?? "") ? words.slice(at) : undefined;
	}
	if (!Object.hasOwn(LAUNCHERS, name)) return undefined;
	// `command -v npm` only asks where npm is
	if (name === "command" && /^-[pvV]*[vV]/.test(words[1] ?? "")) return undefined;
	while (at < words.length && (words[at].startsWith("-") || (name === "env" && ASSIGNMENT.test(words[at])))) {
		if (name === "env" && (words[at] === "-S" || words[at] === "--split-string"))
			return [...(words[at + 1] ?? "").split(/\s+/).filter(Boolean), ...words.slice(at + 2)];
		at += LAUNCHERS[name].includes(words[at]) ? 2 : 1;
	}
	return words.slice(name === "timeout" ? at + 1 : at);
}

/** The command a line really runs: leading keywords, assignments and launchers (also by path) removed. */
export function launchedCommand(argv: readonly string[]): string[] {
	let words = [...argv];
	for (let next = withoutLauncher(words); next !== undefined; next = withoutLauncher(words)) words = next;
	return words;
}
