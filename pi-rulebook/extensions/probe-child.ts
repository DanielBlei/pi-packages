/**
 * The regex check's child half (docs/adr/0002-rules-and-evidence.md, RB-25): a regex that
 * backtracks catastrophically cannot be interrupted in-process, so the
 * comparison runs here, where a deadline can kill it. Reads one JSON payload
 * from stdin — `{ file, kind, oldText, newText, answers }` — and writes the
 * `ProbeResult` JSON to stdout. Launched by `probe-run.ts`.
 *
 * Free of pi types, like rulebook.ts.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { probeRule, type ProbeResult } from "./probe.ts";

/** The payload's shape, checked field by field so a damaged run fails loudly. */
interface Payload {
	readonly file: string;
	readonly kind: "user" | "project";
	readonly oldText: string | undefined;
	readonly newText: string;
	readonly answers: readonly string[];
}

const payload = JSON.parse(readFileSync(0, "utf8")) as Partial<Payload>;
if (
	typeof payload?.file !== "string" ||
	(payload?.kind !== "user" && payload?.kind !== "project") ||
	(payload?.oldText !== undefined && typeof payload.oldText !== "string") ||
	typeof payload?.newText !== "string" ||
	!Array.isArray(payload?.answers) ||
	payload.answers.some((answer) => typeof answer !== "string")
) {
	writeFileSync(2, "probe-child: malformed payload\n");
	process.exit(1);
}
const result: ProbeResult = probeRule(payload.file, payload.kind, payload.oldText, payload.newText, payload.answers as readonly string[]);
writeFileSync(1, `${JSON.stringify(result)}\n`);
