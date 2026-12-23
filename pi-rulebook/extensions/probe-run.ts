/** Runs the regex check in a child process with a deadline (docs/adr/0002-rules-and-evidence.md, RB-25). */

import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ProbeResult } from "./probe.ts";

/** The child is killed after this: a catastrophic regex cannot block the turn for longer (RB-25). Legit checks need jiti startup and a cold cache, so this leaves room for a loaded machine. */
const PROBE_DEADLINE_MS = 5_000;
/** The child can quote up to 2 000 sentences; `spawnSync`'s 1 MiB default throws ENOBUFS on that. */
const PROBE_MAX_BUFFER = 16 * 1024 * 1024;

/** This file's folder: the child half runs next to this module, so it is loaded by the same checkout. */
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * `jiti/register`, the loader hook that runs TypeScript in the child. Node's own
 * type stripping skips `node_modules`, so an npm-installed package's child half
 * would not load without it; plain node is the fallback for a checkout. The
 * subpath is import-only in jiti's exports, so `import.meta.resolve` is the
 * first try and the register file next to the resolved package entry the
 * second. Undefined when jiti cannot be resolved, which cannot happen where
 * this module loaded.
 */
function jitiRegister(): string | undefined {
	try {
		const resolved = import.meta.resolve?.("jiti/register");
		if (typeof resolved === "string" && resolved !== "") return resolved;
	} catch {
		/* fall through to the path next to the package entry */
	}
	try {
		const entry = createRequire(import.meta.url).resolve("jiti");
		const register = join(dirname(entry), "jiti-register.mjs");
		return existsSync(register) ? pathToFileURL(register).href : undefined;
	} catch {
		return undefined;
	}
}

/** The bounded probe's answer: the comparison, or why there is none. */
export type BoundedProbe = { readonly result: ProbeResult } | { readonly skipped: "timeout" | "failed" };

/**
 * `probeRule` in a child process with a deadline (RB-25): the condition in a
 * proposed rule file is the model's, not the user's, so a pattern that
 * backtracks catastrophically must not block the turn that wrote it.
 * A timeout is killed at the deadline; a child that fails to start, crashes or
 * answers nothing recognisable is `failed`. Either way the caller says the
 * check was skipped.
 */
export function boundedProbe(
	file: string,
	kind: "user" | "project",
	oldText: string | undefined,
	newText: string,
	answers: readonly string[],
	deadline = PROBE_DEADLINE_MS,
): BoundedProbe {
	try {
		const register = jitiRegister();
		const child = join(HERE, "probe-child.ts");
		const run = spawnSync(process.execPath, register === undefined ? [child] : ["--import", register, child], {
			input: JSON.stringify({ file, kind, oldText, newText, answers }),
			timeout: deadline,
			killSignal: "SIGKILL",
			maxBuffer: PROBE_MAX_BUFFER,
		});
		if ((run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return { skipped: "timeout" };
		if (run.error !== undefined || run.status !== 0) return { skipped: "failed" };
		const parsed = JSON.parse(run.stdout.toString()) as ProbeResult;
		if (parsed === null || typeof parsed !== "object" || !("kind" in parsed)) return { skipped: "failed" };
		return { result: parsed };
	} catch {
		return { skipped: "failed" };
	}
}
