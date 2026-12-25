/**
 * The regex check's child half (docs/adr/0002-rules-and-evidence.md, RB-25): a regex that
 * backtracks catastrophically cannot be interrupted in-process, so the
 * comparison runs here, where a deadline can kill it. Reads one JSON payload
 * from stdin — `{ file, kind, oldText, newText, samples }` — and writes the
 * `ProbeResult` JSON to stdout. Launched by `probe-run.ts`.
 *
 * Free of pi types, like rulebook.ts.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { probeRule, type ProbeResult, type Sample } from "./probe.ts";

/** The payload's shape, checked field by field so a damaged run fails loudly. */
interface Payload {
	readonly file: string;
	readonly kind: "user" | "project";
	readonly oldText: string | undefined;
	readonly newText: string;
	readonly samples: readonly Sample[];
}

const payload = JSON.parse(readFileSync(0, "utf8")) as Partial<Payload>;
if (
	typeof payload?.file !== "string" ||
	(payload?.kind !== "user" && payload?.kind !== "project") ||
	(payload?.oldText !== undefined && typeof payload.oldText !== "string") ||
	typeof payload?.newText !== "string" ||
	!Array.isArray(payload?.samples) ||
	payload.samples.some((sample) => typeof sample !== "string" && typeof sample?.command !== "string")
) {
	writeFileSync(2, "probe-child: malformed payload\n");
	process.exit(1);
}
const result: ProbeResult = probeRule(payload.file, payload.kind, payload.oldText, payload.newText, payload.samples as readonly Sample[]);
writeFileSync(1, `${JSON.stringify(result)}\n`);
