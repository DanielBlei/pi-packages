/**
 * Keeps the rule table of docs/adr/0001-ground-rules.md and the two case tables in step: every cited
 * rule id exists, and every rule has its own case (the rule cited first) that stops the call and, where it
 * can, one that lets it run.
 * Run: node --test tests/unit/policy-lint.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CASES } from "../fixtures/policy-cases.ts";
import { ENTRIES } from "../fixtures/policy-engine.ts";

const ADR_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "adr");
/** The two rule tables: the session's own calls, and what its subagents may do. */
const RULES = ["0001-ground-rules.md", "0009-subagents.md"].flatMap((file) =>
	[...readFileSync(join(ADR_DIR, file), "utf8").matchAll(/^\| \*\*([A-Z]+-\d+)\*\* \|/gm)].map((m) => m[1]),
);

/** How the dialog reads keys, not a verdict on a call: pinned by tests/unit/dialog.test.ts. */
const NOT_A_VERDICT = ["UI-5"];

/** Rules with only one side: nothing they cover can run, or nothing can stop. */
const NO_RUN_SIDE = new Set(["DANGER-6", "UI-2", "SUB-6", ...NOT_A_VERDICT]);
const NO_STOP_SIDE = new Set(["READ-1", "WRITE-2", "RUN-1", ...NOT_A_VERDICT]);

const rows = [...CASES, ...ENTRIES].map((row) => ({
	id: row.id,
	covers: row.covers,
	outcomes: Object.values(row.expect).map((e) => (typeof e === "string" ? e : e.action)),
}));

test("the rule table is read", () => {
	assert.ok(RULES.length >= 30, `only ${RULES.length} rules parsed`);
	assert.equal(new Set(RULES).size, RULES.length, "a rule id is used twice");
});

test("every cited rule id exists", () => {
	const unknown = rows.flatMap((row) => row.covers.filter((id) => !RULES.includes(id)).map((id) => `${row.id}: ${id}`));
	assert.deepEqual(unknown, []);
});

test("every row cites a rule", () => {
	assert.deepEqual(
		rows.filter((row) => row.covers.length === 0).map((row) => row.id),
		[],
	);
});

test("every rule has a case that stops the call and one that lets it run", () => {
	const missing: string[] = [];
	for (const rule of RULES) {
		// a row's first id is the rule its expectations exercise; the others are what it interacts with
		const outcomes = rows.filter((row) => row.covers[0] === rule).flatMap((row) => row.outcomes);
		const runs = outcomes.some((o) => o === "run" || o === "allow");
		const stops = outcomes.some((o) => o !== "run" && o !== "allow");
		if (!runs && !NO_RUN_SIDE.has(rule)) missing.push(`${rule}: no case that runs`);
		if (!stops && !NO_STOP_SIDE.has(rule)) missing.push(`${rule}: no case that stops`);
	}
	assert.deepEqual(missing, []);
});
