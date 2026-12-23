/** The small parser against the verdicts of pi-keeper's full one, taken once (tests/fixtures/shell-lines.ts). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { bashEdits, provesClaim } from "../../extensions/evidence.ts";
import { STRICTER, TESTS, VERDICTS } from "../fixtures/shell-lines.ts";

// RB-4, BASE-2
test("a line proves a claim where pi-keeper's parser said so, or is stricter on purpose", () => {
	for (const [line, proves] of VERDICTS) assert.equal(provesClaim(line, TESTS), proves && !STRICTER.has(line), line);
	for (const line of STRICTER)
		assert.ok(
			VERDICTS.some(([known, proves]) => known === line && proves),
			`${line}: not a difference`,
		);
});

// RB-5
test("a line edits where pi-keeper's parser said so", () => {
	for (const [line, , edits] of VERDICTS) assert.equal(bashEdits(line), edits, line);
});
