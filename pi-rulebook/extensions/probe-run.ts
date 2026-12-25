/** Runs the regex check in a child process with a deadline (docs/adr/0002-rules-and-evidence.md, RB-25). */

import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { ProbeResult, Sample } from "./probe.ts";

/** The child is killed after this: a catastrophic regex cannot block the turn for longer (RB-25). Legit checks need jiti startup and a cold cache, so this leaves room for a loaded machine. */
const PROBE_DEADLINE_MS = 5_000;
/** The child can quote up to 2 000 sentences; `spawnSync`'s 1 MiB default throws ENOBUFS on that. */
const PROBE_MAX_BUFFER = 16 * 1024 * 1024;

/** This file's folder: the child half runs next to this module, so it is loaded by the same checkout. */
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * `jiti/register`, the loader hook that runs TypeScript in the child: Node's own
 * type stripping skips `node_modules`. jiti belongs to pi, and an installed
 * package is not always inside pi's tree, so pi's folder is asked first.
 * Undefined when there is no jiti: plain node, which is enough in a checkout.
 */
function jitiRegister(): string | undefined {
	for (const from of [join(getPackageDir(), "package.json"), fileURLToPath(import.meta.url)]) {
		try {
			const register = join(dirname(createRequire(from).resolve("jiti")), "jiti-register.mjs");
			if (existsSync(register)) return pathToFileURL(register).href;
		} catch {
			/* not from here */
		}
	}
	return undefined;
}

/** The bounded probe's answer: the comparison, or why there is none. */
export type BoundedProbe = { readonly result: ProbeResult } | { readonly skipped: "timeout" | "failed" };

/** A compiled pi (Bun, SEA) is its own `execPath`: started with a script, it would run pi with our stdin as the prompt. */
export const isNode = (execPath: string): boolean => /^node/i.test(basename(execPath));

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
	samples: readonly Sample[],
	deadline = PROBE_DEADLINE_MS,
	runtime = process.execPath,
): BoundedProbe {
	if (!isNode(runtime)) return { skipped: "failed" };
	try {
		const register = jitiRegister();
		const child = join(HERE, "probe-child.ts");
		const run = spawnSync(runtime, register === undefined ? [child] : ["--import", register, child], {
			input: JSON.stringify({ file, kind, oldText, newText, samples }),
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
