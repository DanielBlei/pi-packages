/** The files a command names as output through its options. */

import { tmpdir } from "node:os";
import { FILE_WRITERS, OUTPUT_WRITERS, type OptionSpec } from "../modes/write-flags.ts";
import type { Target } from "./git-and-flags.ts";

/**
 * Targets of a FILE_WRITERS command: every operand, plus the directory of
 * `-t` / `--target-directory` (sources count too). null when they can't be
 * known: a flag not in the table (it might take a value), a missing flag
 * value, or no operands at all.
 */
export function fileWriterTargets(name: string, args: string[], globs: boolean[]): Target[] | null {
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
export function scanOptions(spec: OptionSpec, args: readonly string[], globs: readonly boolean[]): OptionScan | null {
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
export function isRemoteSpec(word: string): boolean {
	return /^[a-z+]+:\/\//i.test(word) || /^[^/]*:/.test(word);
}

/** The old tar style `tar czf out.tgz dir`: letters without a dash, each value-taking letter followed by its word, in order. */
export function expandOldTar(args: string[], globs: boolean[]): { args: string[]; globs: boolean[] } | null {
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
export function writeOutTargets(formats: readonly Target[]): Target[] {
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
export function xxdOperands(args: string[], globs: boolean[]): { operands: Target[]; revert: boolean } {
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

/** The files and directories a git command names as output. */
function gitNamedTargets(
	args: string[],
	globs: boolean[],
	at: (k: number) => Target,
	valueOf: (...flags: string[]) => Target[],
	some: (targets: Target[]) => Target[] | undefined,
): Target[] | undefined {
	let i = 0;
	while (i < args.length && (args[i] ?? "").startsWith("-")) i += ["-C", "-c", "--git-dir", "--work-tree"].includes(args[i] ?? "") ? 2 : 1;
	const sub = args[i];
	// `git -C d config -f x` writes `d/x`; a `-C` nobody can read leaves the name as typed
	const moved = args.slice(0, i).reduce((at, a, k) => (args[k - 1] !== "-C" ? at : /^[/~]/.test(a) || at === "" ? a : `${at}/${a}`), "");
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

export function namedWriteTargets(name: string, args: string[], globs: boolean[]): Target[] | undefined {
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
		case "git":
			return gitNamedTargets(args, globs, at, valueOf, some);
		default:
			return undefined;
	}
}
