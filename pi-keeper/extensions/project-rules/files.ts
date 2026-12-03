/** Where the files of a project are, and writing them safely. */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { countWork } from "../perf.ts";
import { RULES_FILE } from "./parse.ts";

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Nearest ancestor of `cwd` with a `.git` entry (file or directory), else `cwd`. */
export function findProjectRoot(cwd: string): string {
	let dir = resolve(cwd);
	for (;;) {
		countWork("fs");
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return resolve(cwd);
		dir = parent;
	}
}

export function rulesPath(cwd: string): string {
	return join(findProjectRoot(cwd), RULES_FILE);
}

/** True when `path` lies strictly inside `dir` (both resolved; a path prefix alone is not enough). */
export function isInsideDir(path: string, dir: string): boolean {
	return resolve(path).startsWith(`${resolve(dir)}${sep}`);
}

export function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** Cheap change detector for the rules file (stat only). */
export function fileSignature(file: string): string {
	try {
		countWork("fs");
		const st = statSync(file);
		return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
	} catch {
		return "absent";
	}
}

/** Write via a temp file in the same directory, then rename. */
export function atomicWrite(file: string, content: string): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, content, { mode: 0o600 });
		renameSync(tmp, file);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// nothing to clean up
		}
		throw error;
	}
}
