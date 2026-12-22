/**
 * Hazard scan of inline python (ADR 0006: python is judged by what it visibly does). The strict analyzer
 * (python.ts) decides what may be *allowed*; this one reads any script, including those it refuses, and
 * says what the script visibly does as shell lines: `rm -r -- 'p'`, `touch -- 'p'`, `cat -- 'p'`, the
 * text of `os.system` or `subprocess`, `env`. Only the hazard checks read those lines, so it can add an
 * ask and never an allow.
 *
 * The script is parsed with python's own `ast` in `python3 -I -S` from an empty directory; it is never
 * run or imported. A delete or a command that can't be resolved becomes one on `"$PK_UNRESOLVED"`, which
 * the shell checks ask about; an unresolved write path is left out, as auto does for `tee $OUT`.
 *
 * Not seen: obfuscated code, and writes made inside libraries (`df.to_csv`). Extracting a zip or tar
 * archive counts as a write to the target directory; the member names inside it are not seen.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOURCE } from "./python-hazard-source.ts";

const cache = new Map<string, readonly string[]>();
const CACHE_LIMIT = 256;
const TIMEOUT_MS = 2000;

/** Listed when the scan did not reach the end of the script: out of time, a crash, or too many effects. A delete of an unknown target, so it asks. */
export const UNREAD = 'rm -- "$PK_UNREAD"';

/**
 * The shell lines a script visibly amounts to, parsed by `interpreter` (already vetted by the caller).
 * A scan that fails to run reports one unresolved command, so it asks rather than passing.
 */
export function pythonHazards(
	script: string,
	interpreter: string,
	pathEnv: string,
	argv: readonly (string | null)[] = [],
): readonly string[] {
	const args = JSON.stringify(argv);
	const key = `${interpreter}\0${createHash("sha256").update(script).digest("hex")}\0${args}`;
	const hit = cache.get(key);
	if (hit !== undefined) return hit;
	const lines = scan(script, interpreter, pathEnv, args);
	if (cache.size >= CACHE_LIMIT) cache.clear();
	cache.set(key, lines);
	return lines;
}

function scan(script: string, interpreter: string, pathEnv: string, args: string): readonly string[] {
	// the script could not be looked at at all: ask, as for a delete whose target is unknown
	const failed = [UNREAD];
	let neutral: string;
	try {
		neutral = mkdtempSync(join(tmpdir(), "pi-keeper-pyan-"));
	} catch {
		return failed;
	}
	try {
		const result = spawnSync(interpreter, ["-I", "-S", "-c", SOURCE, args], {
			input: script,
			timeout: TIMEOUT_MS,
			env: { PATH: pathEnv, LC_ALL: "C" },
			cwd: neutral,
			stdio: ["pipe", "pipe", "pipe"],
			encoding: "utf8",
			maxBuffer: 1024 * 1024,
		});
		if (result.error !== undefined || result.status !== 0) return failed;
		const parsed: unknown = JSON.parse(result.stdout);
		return Array.isArray(parsed) && parsed.every((line) => typeof line === "string") ? parsed : failed;
	} catch {
		return failed;
	} finally {
		try {
			rmSync(neutral, { recursive: true, force: true });
		} catch {
			// best effort
		}
	}
}
