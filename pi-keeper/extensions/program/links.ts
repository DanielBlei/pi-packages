/** Links, copies and clones a command writes through. */

import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { isInsideScratch, type Scratch } from "../bash/paths.ts";
import { launchedCommand } from "../bash/lexer.ts";
import { maskScratchHeredocs } from "../bash/prefix.ts";
import { nestedScripts } from "../bash/scan.ts";
import { lex } from "./lex.ts";
import { ASSIGN_WORD } from "./render.ts";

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
