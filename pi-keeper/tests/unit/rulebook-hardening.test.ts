/** Bugs the frozen rulebook shares with pi-rulebook, fixed in both (docs/adr/0010-rulebook.md). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { endDialogs, isDialogLocked, withDialogLock } from "../../extensions/dialog-lock.ts";
import { reviewPages } from "../../extensions/keeper/review-pages.ts";
import { setRuleField } from "../../extensions/rulebook/edit.ts";
import { provesClaim } from "../../extensions/rulebook/evidence.ts";
import { boundedProbe } from "../../extensions/rulebook/probe-events.ts";
import { findRuleMatches, loadRulebook } from "../../extensions/rulebook/rulebook.ts";
import { verdictEvidence } from "../../extensions/rulebook/verdict.ts";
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

// RB-29
test("a pattern that never ends is stopped, and its rule is left out until its text changes", () => {
	const dir = tempDir("rb-slow-");
	const rules = join(dir, "pi-keeper", "rules");
	mkdirSync(rules, { recursive: true });
	const text = (condition: string) => `---\ndescription: d\ncondition: ${condition}\n---\nb\n`;
	writeFileSync(join(rules, "slow.md"), text("^(\\w+\\s?)+works$"));
	writeFileSync(join(rules, "good.md"), text("tests pass"));
	const load = () => loadRulebook({ cwd: dir, agentDir: dir, trustedHash: () => undefined });
	const answer = "I changed the parser and the loader so that both read one table and all the tests pass!";
	assert.equal(load().rules.length, 2);
	assert.deepEqual(
		findRuleMatches(load().rules, answer, new Set()).map(({ rule }) => rule.name),
		["good"],
	);
	assert.deepEqual(
		load().rules.map(({ name }) => name),
		["good"],
	);
	assert.match(load().problems[0]?.problem ?? "", /too slow/);
	writeFileSync(join(rules, "slow.md"), text("it works"));
	assert.equal(load().rules.length, 2);
	assert.equal(provesClaim(`npm ${"test ".repeat(12)}`, /^npm (\w+\s?)+!$/), false);
});

// RB-30
test("a rule file that is a device, a folder or too large is a problem; a link to a plain file is read", () => {
	const dir = tempDir("rb-file-");
	const rules = join(dir, "pi-keeper", "rules");
	mkdirSync(join(rules, "folder.md"), { recursive: true });
	const text = "---\ndescription: d\ncondition: tests pass\n---\nb\n";
	writeFileSync(join(dir, "elsewhere.md"), text);
	writeFileSync(join(rules, "large.md"), text + "x".repeat(256 * 1024));
	symlinkSync("/dev/zero", join(rules, "device.md"));
	symlinkSync(join(dir, "elsewhere.md"), join(rules, "link.md"));
	const book = loadRulebook({ cwd: dir, agentDir: dir, trustedHash: () => undefined });
	assert.deepEqual(
		book.rules.map(({ name }) => name),
		["link"],
	);
	assert.deepEqual(book.problems.map(({ file }) => basename(file)).sort(), ["device.md", "folder.md", "large.md"]);
});

// RB-8
test("a judge whose provider ignores the abort signal does not hold the turn", async () => {
	const stop = new AbortController();
	const modelRegistry = { streamSimple: () => ({ result: () => new Promise(() => {}) }) };
	const ctx = { signal: stop.signal, modelRegistry } as unknown as ExtensionContext;
	const asked = verdictEvidence(ctx, { provider: "a", id: "b" } as never, { rule: "r", claim: "c", proofs: [] });
	stop.abort();
	const result = await asked;
	assert.deepEqual([result.answer, result.verdict], ["aborted", undefined]);
});

// RB-18
test("changing one field leaves the endings of the other lines alone", () => {
	const text = "---\r\ndescription: d\ncondition: x\r\n---\nb\r\n";
	assert.equal(setRuleField(text, "enabled", "false"), "---\r\ndescription: d\ncondition: x\r\nenabled: false\r\n---\nb\r\n");
	assert.equal(setRuleField(text, "description", "e"), text.replace("description: d", "description: e"));
});
