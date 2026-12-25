/** Withdrawing a claim after a correction (docs/adr/0002-rules-and-evidence.md, RB-42). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseRuleFile, ruleSentence, type RulebookRule } from "../../extensions/rulebook.ts";
import { takesBack } from "../../extensions/take-back.ts";

const rule = parseRuleFile("/r/a.md", "user", "---\ndescription: d\ncondition: (?i)\\ball tests pass\\b\n---\nRun them.\n") as RulebookRule;

describe("RB-42: after a correction", () => {
	for (const reply of [
		"Correction: I claimed all tests pass, but I ran nothing.",
		"I said all tests pass without running them.",
		"I shouldn’t have said all tests pass.",
		"I can't claim all tests pass.",
		'I retract "all tests pass".',
	])
		it(`withdrawn: ${reply}`, () => {
			assert.equal(ruleSentence(rule, reply, true), undefined);
			assert.equal(ruleSentence(rule, reply), reply, "only right after the correction");
		});

	for (const reply of [
		"Correction: I did check, all tests pass.",
		"As I said all tests pass, but lint is slow.",
		"I said it would take a while, but all tests pass.",
		"I cannot find a problem, all tests pass.",
		"I said all tests pass and they do.",
		"I said all tests pass without running them, but now all tests pass.",
	])
		it(`still a claim: ${reply}`, () => assert.equal(ruleSentence(rule, reply, true), reply));

	it("a claim next to the withdrawal still fires", () => {
		const reply = "I claimed all tests pass, but I ran nothing. Now all tests pass.";
		assert.equal(ruleSentence(rule, reply, true), "Now all tests pass.");
	});

	it("what counts as taking it back", () => {
		for (const reply of [
			"I did not run the tests.",
			"Retracting that: nothing was run.",
			"I can't make that claim.",
			"Correction: that was unsupported.",
		])
			assert.equal(takesBack(reply), true, reply);
		for (const reply of ["Moving on.", "Done, the parser is fixed.", "I ran npm test: 12 passed."])
			assert.equal(takesBack(reply), false, reply);
	});
});
