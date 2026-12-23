/** Bugs the frozen rulebook shares with pi-rulebook, fixed in both (docs/adr/0010-rulebook.md). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { endDialogs, isDialogLocked, withDialogLock } from "../../extensions/dialog-lock.ts";
import { reviewPages } from "../../extensions/keeper/review-pages.ts";
import { provesClaim } from "../../extensions/rulebook/evidence.ts";
import { boundedProbe } from "../../extensions/rulebook/probe-events.ts";
import { tempDir } from "../mocks/temp.ts";

// MOVE-7
test("a dialog that waits when its session ends does not block the next session", async () => {
	const [ending, next] = [{ sessionManager: {} }, { sessionManager: {} }];
	void withDialogLock(ending, () => new Promise(() => {}));
	let opened = false;
	const waiting = withDialogLock(ending, async () => {
		opened = true;
	});
	endDialogs(ending);
	await waiting;
	assert.equal(await withDialogLock(next, async () => "opened"), "opened");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual([opened, isDialogLocked()], [false, false]);
});

// RB-4
test("a negated command is no evidence, behind a launcher too", () => {
	for (const command of ["! npm test", "time ! npm test"]) assert.equal(provesClaim(command, /\bnpm test\b/), false, command);
	assert.equal(provesClaim("time npm test", /\bnpm test\b/), true);
});

// RB-25
test("the regex check starts nothing when the runtime is not node", () => {
	const dir = tempDir("pk-runtime-");
	const pi = join(dir, "pi");
	writeFileSync(pi, `#!/bin/sh\ntouch "${dir}/started"\n`, { mode: 0o755 });
	assert.deepEqual(boundedProbe("/r/a.md", "user", undefined, "x", ["an answer"], 5_000, pi), { skipped: "failed" });
	assert.equal(existsSync(join(dir, "started")), false);
});

test("the review shows the whole text of a rule file", () => {
	const text = "---\ncondition: x\n---\nRun ./script.sh";
	assert.deepEqual(reviewPages([{ file: "/p/.pi/rules/a.md", text }], "/p"), [`── .pi/rules/a.md\n${text}`]);
});
