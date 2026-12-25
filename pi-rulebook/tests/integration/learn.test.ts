/** How rules are made and improve (docs/adr/0005-how-rules-improve.md). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { sandboxed, start, userRules, writeRule } from "../mocks/rules.ts";
import { RULE_MESSAGE } from "../../extensions/rulebook.ts";

const RULE =
	"description: Claims need a run.\ncondition: (?i)\\ball tests pass\\b\nunless-ran: \\bnpm test\\b\njudge: evidence\nrefire: true";

describe("LEARN: the user decides what is a rule", () => {
	it("LEARN-1: a rule that keeps firing is left as written, and no rule is added", async () => {
		const sb = sandboxed();
		const file = writeRule(sb, "claims.md", RULE, "Run them.");
		const before = readFileSync(file, "utf8");
		const h = await start(sb);
		await h.session();
		const files = readdirSync(userRules(sb)).sort();
		for (let i = 0; i < 12; i++) {
			await h.say("No, that is wrong again. Always run the tests first.");
			await h.answers("All tests pass.");
			await h.settle();
		}
		assert.equal(h.delivered(RULE_MESSAGE).length, 12);
		assert.equal(readFileSync(file, "utf8"), before);
		assert.deepEqual(readdirSync(userRules(sb)).sort(), files);
		assert.deepEqual(h.userMessages, [], "nothing is asked of the model either");
	});

	it("LEARN-2 and LEARN-3: without a match nothing reaches the model, and no model is asked about an answer", async () => {
		const sb = sandboxed();
		writeRule(sb, "claims.md", RULE, "Run them.");
		const h = await start(sb);
		await h.session();
		await h.say("Fix the parser.");
		await h.answers("Fixed; I did not run the tests.");
		assert.deepEqual(
			h.entries.filter(({ type }) => type === "custom_message"),
			[],
		);
		await h.answers("All tests pass.");
		assert.equal(h.delivered(RULE_MESSAGE).length, 1);
		assert.equal(h.modelCalls.length, 0, "a claim without a command has nothing to judge");
	});
});
