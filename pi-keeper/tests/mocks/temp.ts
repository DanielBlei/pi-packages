/**
 * Temp dirs for tests: made like `mkdtempSync`, removed when the test process exits. For dirs a
 * sandbox already cleans (`makeSandbox` + `sandboxed()`), keep using `mkdtempSync` directly.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];
process.on("exit", () => {
	for (const dir of made) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// already gone, or another test's cleanup raced: nothing to remove
		}
	}
});

/** A `mkdtempSync(join(base, prefix))` that is removed when the process exits. */
export function tempDir(prefix: string, base: string = tmpdir()): string {
	const dir = mkdtempSync(join(base, prefix));
	made.push(dir);
	return dir;
}
