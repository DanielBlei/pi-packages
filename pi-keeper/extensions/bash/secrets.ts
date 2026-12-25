import { gitGlobals } from "./git-globals.ts";
import { homedir } from "node:os";
import { basename } from "node:path";
import { withoutCaptured } from "./captured.ts";
import { SHELLS } from "../modes/command-names.ts";
import { expandHome, type SecretContext } from "./paths.ts";
import { PIPE_TO_SHELL, isShellRead, restOfLine } from "./tokenizer.ts";
import { ASSIGNMENT, feedConsumer } from "./prefix.ts";
import { nestedScripts, scanUnits } from "./scan.ts";
import { AWK_COMMANDS } from "./git-and-flags.ts";
import { SECRET_ENV_NAME, SECRET_PRINT_NAME, templateFilePath } from "./tool-blockers.ts";
import { flatUnit, hidesBracketMember, isSecretFrom, quotedLiteralWords, walkUnits, type Dir } from "./walk.ts";
import { globMatchesSecretFile, globMatchesSecretOnDisk } from "./uploads.ts";

/**
 * True when the command names a secret file anywhere (see isSecretFile),
 * directly or through a glob that can match a .env file (`.en*`, `.e[n]v`).
 */
export function isSecretCommand(command: string, ctx?: SecretContext): boolean {
	const quoted = quotedLiteralWords(command);
	const wideGlobs = widensGlobs(command);
	// a quoted or escaped member (`.en[v\]]`) is lost when quotes are removed, so such a bracket may match anything
	const units = scanUnits(command);
	const shown = hideCaptured(command, ctx);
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
		printsSecretVariable(shown) ||
		dumpsEnvironment(command) ||
		printsCredentials(shown, ctx)
	);
}

/** `command` as far as it can print a credential: captured printers taken out (see captured.ts). */
export function hideCaptured(command: string, ctx?: SecretContext): string {
	return withoutCaptured(command, (script) => printsCredentials(script, ctx));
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
	const args = unit.slice(1);
	const sub = args[gitGlobals(args).at];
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
		// `declare -p NAME` shows the value, like `echo $NAME`
		if (/^(declare|typeset|export|readonly|local)$/.test(name) && args.some((a) => /^-[a-zA-Z]*p/.test(a)))
			if (args.some((a) => !a.startsWith("-") && !a.includes("=") && isSecretPrintName(a))) return true;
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
		if (printsStoredSecret(name, args)) return true;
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
			const toOutput = args.some((a, k) => a === "--to=-" || (a === "--to" && args[k + 1] === "-"));
			if (words.includes("extract") && secrets && toOutput) return true;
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
			if (pair("secretsmanager", "get-secret-value") || pair("secretsmanager", "batch-get-secret-value")) return true;
			if (has("--with-decryption") && ["get-parameter", "get-parameters", "get-parameters-by-path"].some((verb) => pair("ssm", verb)))
				return true;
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

/** `pass` subcommands that show no secret; any other first word is an entry to show. */
const PASS_QUIET = new Set(
	"ls list find search insert add edit generate rm remove delete mv rename cp copy git init help version".split(" "),
);
const OP_VALUE_FLAGS = new Set(["--account", "--config", "--format", "--session", "--encoding"]);

/** Secret stores and key exports, matched by the tool's verb: listings and metadata run. */
function printsStoredSecret(name: string, args: readonly string[]): boolean {
	const words = args.filter((a, k) => !a.startsWith("-") && !(name === "op" && OP_VALUE_FLAGS.has(args[k - 1] ?? "")));
	const [verb = "", second = ""] = words;
	const follows = (...path: string[]): boolean => words.some((_, at) => path.every((word, k) => words[at + k] === word));
	if (name === "az") return follows("account", "get-access-token") || follows("keyvault", "secret", "show");
	if (name === "vault") return verb === "read" || (verb === "kv" && (second === "get" || second === "read"));
	if (name === "pass") {
		// `-c` puts it on the clipboard, not on the output
		if (verb === "" || args.some((a) => /^(-[a-zA-Z]*c|--clip)/.test(a))) return false;
		return !PASS_QUIET.has(verb);
	}
	if (name === "op") return verb === "read" || (verb === "item" && second === "get");
	if (name === "secret-tool") return verb === "lookup" || verb === "search";
	return (name === "gpg" || name === "gpg2") && args.some((a) => a === "--export-secret-keys" || a === "--export-secret-subkeys");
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
