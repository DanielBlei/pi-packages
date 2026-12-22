/**
 * Replays tests/fixtures/policy-engine.ts against the current rules: every entry in every mode,
 * twin links are consistent. POLICY_STRICT=1 asserts the rule's answer on known gaps too.
 * Run: node --test tests/unit/policy-engine.test.ts
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { GLOBAL_RULES, MODES } from "../../extensions/modes/table.ts";
import type { ChildMode } from "../../extensions/modes/prompts.ts";
import { bashWhy } from "../../extensions/rules/why.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import { approvalBreakdown, formatBreakdown, isReadOnlyCommand } from "../../extensions/bash/verdict.ts";
import { createScratchDir } from "../../extensions/bash/paths.ts";
import { ENTRIES, expected, judge, type DecisionApi, type FixtureEnv } from "../fixtures/policy-engine.ts";

// A later phase gives "a name that is already in the environment" its own rule (such a name is never
// substituted). Export a name here so that rule's near-miss is real in this process; no entry uses it yet.
process.env.pk_fixture_exported = "1";

const STRICT = process.env.POLICY_STRICT === "1";
const MODE_NAMES: ChildMode[] = ["default", "auto", "plan"];
const api: DecisionApi = { evaluate, MODES, GLOBAL_RULES, approvalBreakdown, formatBreakdown, isReadOnlyCommand, bashWhy };
const env: FixtureEnv = { scratch: createScratchDir(), cwd: "/home/user/project" };
after(() => rmSync(env.scratch, { recursive: true, force: true }));

for (const mode of MODE_NAMES) {
	for (const entry of ENTRIES) {
		test(`${entry.covers.join(" ")} ${entry.id} [${mode}]`, () => {
			const want = expected(entry, mode, STRICT);
			const got = judge(entry, mode, api, env);
			const label = entry.command(env);
			assert.equal(got.action, want.action, `${label}: action`);
			if (want.rule === undefined) return; // a rule the code does not meet yet: only the action is decided
			assert.equal(got.rule, want.rule, `${label}: rule`);
			if (want.why === undefined) assert.equal(got.why, undefined, `${label}: no reason expected`);
			else assert.match(got.why ?? "", want.why, `${label}: reason`);
		});
	}
}

test("ids are unique and twin links resolve both ways", () => {
	const ids = ENTRIES.map((e) => e.id);
	assert.equal(new Set(ids).size, ids.length, "duplicate id");
	const byId = new Map(ENTRIES.map((e) => [e.id, e]));
	for (const entry of ENTRIES) {
		if (entry.twin === undefined) continue;
		const twin = byId.get(entry.twin);
		assert.ok(twin !== undefined, `${entry.id}: twin ${entry.twin} does not exist`);
		assert.equal(twin.twin, entry.id, `${entry.id}: twin ${entry.twin} does not link back`);
	}
});

test("every near-miss has a positive twin and is a guard", () => {
	for (const entry of ENTRIES.filter((e) => e.id.startsWith("near/"))) {
		assert.equal(entry.guard, true, `${entry.id} must be a guard`);
		assert.equal(entry.twin, entry.id.replace("near/", "pos/"));
	}
});
