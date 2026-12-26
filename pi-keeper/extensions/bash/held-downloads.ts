/**
 * `$(curl …)` that is only held or printed (ADR 0001 DANGER-2, ADR 0005). The harm is running downloaded
 * text, so one thing anywhere in the line that runs text, or one shape not read with certainty, keeps the ask.
 */

import { basename } from "node:path";
import { COMMAND_RUNNERS, isInterpreterName, PRIVILEGE_COMMANDS, RTK_RUNNERS, runsElsewhere } from "../modes/command-names.ts";
import { ASSIGNS, readCommands, SUB, type Command, type Sub } from "./line-reader.ts";

const DOWNLOADS = /\b(curl|wget)\b/;

/** Run text they are given or a file they read, besides the shells, interpreters and command runners. */
const RUNS_TEXT = new Set([
	"trap",
	"alias",
	"builtin",
	"coproc",
	"let",
	"unset",
	"enable",
	"hash",
	"bind",
	"complete",
	"mapfile",
	"readarray",
	"fc",
	"at",
	"batch",
	"crontab",
	"make",
	"just",
	"sed",
	"dlx",
	"rsync",
	"scp",
	"sftp",
	"mysql",
	"mariadb",
]);

/** Interpreter names that are also common subcommands (`gh release view`): they count as the command word only. */
const ALSO_SUBCOMMANDS = new Set([".", "view", "more"]);

/** Variables that make a program load or run code. */
const CODE_VARIABLE =
	/^((BASH|LD|DYLD|GIT|NODE|PYTHON|PERL|RUBY|JAVA)_\w*|\w*(PATH|OPTIONS|OPTS|FLAGS|COMMAND|SHELL|EDITOR|PAGER|ASKPASS|PRELOAD|WRAPPER)|PATH|IFS|ENV|HOME|ZDOTDIR|SHELLOPTS|BASHOPTS|PS\d|VISUAL|BROWSER|LESSOPEN|LESSCLOSE|CC|CXX|LD|MAKE|RUSTC)$/i;

/** An option whose value is a program to run. */
const RUNS_VALUE = /^-[\w-]*(exec|command|cmd|program|shell|editor|pager|hook|-pack)/i;

/** Expansions that evaluate a variable's text: `$[…]`, `${!x}`, `${a[$x]}`, `${x:$y}`, `${x@P}`. */
const EVALUATES = /\$\[|\$\{(!|#?\w+(\[|:(?![-+=?])|@))/;

/** Print or test the text they are given. */
const PRINTS = new Set(["echo", "printf", "test", "[", "[["]);

const holds = (word: string): boolean => word.includes("$") || word.search(SUB) !== -1;

function runsText({ words, run }: Command): boolean {
	const [root = "", ...args] = run;
	// a command named by a variable, a substitution or a path, or a `time -p` left over
	if (root.search(SUB) !== -1 || root === "." || /^-|[$/]/.test(root)) return true;
	if (runsElsewhere(basename(root), args) || (words.includes("rtk") && words.some((w) => RTK_RUNNERS.has(w)))) return true;
	if (
		words.some((w) => {
			const name = basename(w);
			if (ALSO_SUBCOMMANDS.has(name)) return w === root;
			return isInterpreterName(name) || COMMAND_RUNNERS.has(name) || PRIVILEGE_COMMANDS.has(name) || RUNS_TEXT.has(name);
		})
	)
		return true;
	// an assignment, also one handed to a command (`declare`, `export`, `env`-like)
	const assigns = words.some((word) => {
		const name = ASSIGNS.exec(word)?.[1];
		return name !== undefined && CODE_VARIABLE.test(name) && holds(word);
	});
	if (assigns || words.some((w) => RUNS_VALUE.test(w))) return true;
	// `read`, `for` and `printf -v` set the variables they name
	if (["read", "for", "printf"].includes(root) && args.some((a) => CODE_VARIABLE.test(a))) return true;
	// `git -c` and `git config` take programs
	if (root === "git" && args.some((a) => a === "-c" || a === "config") && args.some(holds)) return true;
	// these evaluate a name or a number as an expression
	if (["export", "local", "readonly", "declare", "typeset"].includes(words[0] ?? "") && words.some((w) => /^-\w*[in]/.test(w))) return true;
	if (root === "[[" && args.some((a) => /^-(eq|ne|lt|le|gt|ge|v)$/.test(a))) return true;
	return (root === "test" || root === "[") && args.includes("-v");
}

/** True when each download in `command`'s substitutions goes into a variable or to something that only prints it. */
function placed(command: Command, sub: Sub): boolean {
	const [root = ""] = command.run;
	const prints = PRINTS.has(root) && !(root === "printf" && command.run.some((a) => a.startsWith("-v")));
	return [...command.assigned, ...(prints ? command.run.slice(1) : [])].some((word) => word.includes(sub.mark));
}

/** True when the line's downloads are only captured or printed, and nothing in it can run them. */
export function onlyHoldsDownloads(line: string): boolean {
	if (EVALUATES.test(line)) return false;
	const holdsOnly = (script: string, base: number): boolean => {
		const commands = readCommands(script, base);
		return (
			commands !== null &&
			commands.every(
				(command) =>
					!runsText(command) &&
					command.subs.every((sub) => {
						const body = line.slice(sub.start + 2, sub.end - 1);
						return (!DOWNLOADS.test(body) || placed(command, sub)) && holdsOnly(body, sub.start + 2);
					}),
			)
		);
	};
	return holdsOnly(line, 0);
}
