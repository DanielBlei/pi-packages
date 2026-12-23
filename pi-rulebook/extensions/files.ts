/** Atomic file writes, and the private folder this package keeps its state in (docs/adr/0003-beside-pi-keeper.md, FILE-1). */

import { chmodSync, closeSync, constants, fchmodSync, linkSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/**
 * Write `text` to `file` atomically, mode 0600 unless `mode` says otherwise: a
 * fresh random-named tmp file opened O_EXCL|O_NOFOLLOW (a planted file or
 * symlink at the name fails), then rename. The tmp is removed if anything
 * fails. Throws on failure. `verify`, when given, runs after the tmp is
 * written and before the rename, with the tmp's path: it throws to stop the
 * rename (a folder that changed under the write, say).
 */
export function writeFileAtomic(file: string, text: string, mode = 0o600, verify?: (tmp: string) => void): void {
	const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
	try {
		const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
		try {
			// set exactly, past the umask: a rewritten file keeps the mode it had
			if (mode !== 0o600) fchmodSync(fd, mode);
			// a short write (a full disk, a file size limit) returns a smaller count without throwing: write the rest or fail
			const bytes = Buffer.from(text, "utf8");
			for (let done = 0; done < bytes.length; ) {
				const wrote = writeSync(fd, bytes, done, bytes.length - done);
				if (wrote <= 0) throw new Error(`could not write ${file}: no bytes written`);
				done += wrote;
			}
		} finally {
			closeSync(fd);
		}
		verify?.(tmp);
		renameSync(tmp, file);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

const exists = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "EEXIST";

/**
 * Write a file that must not exist yet, 0600: false when it does. It appears with all its text or not at all,
 * except on a disk without hard links (exFAT, some network mounts), where it is written in place.
 */
export function createFile(file: string, text: string, link: typeof linkSync = linkSync): boolean {
	const tmp = `${file}.${randomBytes(8).toString("hex")}.new`;
	writeFileAtomic(tmp, text);
	try {
		link(tmp, file);
		return true;
	} catch (error) {
		if (exists(error)) return false;
	} finally {
		rmSync(tmp, { force: true });
	}
	let fd: number;
	try {
		fd = openSync(file, "wx", 0o600);
	} catch (error) {
		if (exists(error)) return false;
		throw error;
	}
	try {
		writeSync(fd, text);
	} catch (error) {
		rmSync(file, { force: true });
		throw error;
	} finally {
		closeSync(fd);
	}
	return true;
}

export const stateDir = (agentDir: string): string => join(agentDir, "pi-rulebook");
export const stateFile = (agentDir: string, name: string): string => join(stateDir(agentDir), name);

/** Create the state folder, 0700. Throws when it cannot. */
export function ensureStateDir(agentDir: string): void {
	const dir = stateDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		/* not ours to change */
	}
}

/** Write one state file, 0600. Throws when it cannot. */
export function writeState(agentDir: string, name: string, value: unknown): void {
	ensureStateDir(agentDir);
	writeFileAtomic(stateFile(agentDir, name), `${JSON.stringify(value, null, "\t")}\n`);
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
