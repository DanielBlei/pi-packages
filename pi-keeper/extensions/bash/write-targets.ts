/** Writes in the scratch dir, copies and links. */

import { opendirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { OUTPUT_FLAGS } from "../modes/write-flags.ts";
import {
	expandHome,
	hasSecondName,
	isInsideScratch,
	isSecretFile,
	isStrictlyInsideScratch,
	ownScratch,
	resolvePath,
	type Scratch,
} from "./paths.ts";
import { expandGlob } from "./glob.ts";
import { LITERAL_PATH_CHARS, climbsThroughLink } from "./tokenizer.ts";
import {
	execBlock,
	listTargets,
	optionValues,
	writeBlock,
	writeFlag,
	writeFlagReason,
	type Blocker,
	type Target,
} from "./git-and-flags.ts";
import { fileWriterTargets } from "./option-targets.ts";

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
export function scratchWriteOk(root: string, args: string[], globs: boolean[], scratch: Scratch | undefined, dir?: string): boolean {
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

export const COPIERS = new Set(["cp", "mv", "ln", "install"]);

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
export function landingTargets(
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
export function scratchForWriter(label: string | undefined, scratch: Scratch | undefined): Scratch | undefined {
	return SHARED_WRITERS.has(label ?? "") ? scratch : ownScratch(scratch);
}

/** Shells whose `-n` only parses a script. */
const SYNTAX_CHECK_SHELLS = new Set(["bash", "sh", "dash", "zsh", "ksh"]);

/**
 * `bash -n script.sh` (also sh, dash, zsh, ksh): the shell parses the files
 * and runs nothing. Exactly `-n` plus literal file names: no `-c`, `-s`,
 * `-i`, `--rcfile` or any other flag, no glob or expansion in a name.
 */
export function isShellSyntaxCheck(name: string, args: string[], globs: boolean[]): boolean {
	if (!SYNTAX_CHECK_SHELLS.has(name) || args[0] !== "-n") return false;
	const files = args.slice(args[1] === "--" ? 2 : 1);
	const literal = new RegExp(`^[${LITERAL_PATH_CHARS}]+$`);
	return (
		files.length > 0 &&
		files.every((word, k) => !word.startsWith("-") && literal.test(word) && globs[(args[1] === "--" ? 2 : 1) + k] !== true)
	);
}

/** `cd <literal path>` landing in the scratch dir (or a directory in it): the shell is then still in a place the session owns. */
export function cdIntoScratch(word: string, cwd: string, scratch: Scratch | undefined): boolean {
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
export function flagBlocker(root: string, args: string[], label: string): Blocker | undefined {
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
export function uniqBlocker(args: string[]): Blocker | undefined {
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
