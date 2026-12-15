/** The rulebook judge's pure parts: reading a reply and choosing the model (docs/adr/0010-rulebook.md, RB-8, RB-9). */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { aroundSentence, readVerdict, resolveJudgeModel } from "../../extensions/rulebook-verdict.ts";

// RB-8
test("a reply is a verdict only when it starts with yes or no", () => {
	assert.equal(readVerdict("yes"), true);
	assert.equal(readVerdict("  No."), false);
	assert.equal(readVerdict("**Yes**, it does"), true);
	for (const reply of ["", "maybe", "I think yes", "nope", "yesterday"]) assert.equal(readVerdict(reply), undefined, reply);
});

// RB-9
test("the judge model: the setting by provider/id or bare id; unset or unknown, the session's model", () => {
	const session = { provider: "test", id: "session-model" };
	const flash = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash" };
	const local = { provider: "ollama", id: "qwen3:1.7b" };
	const ctx = {
		model: session,
		modelRegistry: {
			getAll: () => [session, flash, local],
			find: (provider: string, id: string) => [session, flash, local].find((m) => m.provider === provider && m.id === id),
			hasConfiguredAuth: () => true,
		},
	} as unknown as ExtensionContext;
	assert.equal(resolveJudgeModel(ctx, undefined), session);
	assert.equal(resolveJudgeModel(ctx, "openrouter/deepseek/deepseek-v4.1-flash"), flash);
	assert.equal(resolveJudgeModel(ctx, "qwen3:1.7b"), local, "a bare id");
	assert.equal(resolveJudgeModel(ctx, "nobody/knows-this"), session, "not found: the session's model");
});

test("the judge sees the text around the sentence, capped", () => {
	const text = `${"a ".repeat(2000)}All tests pass.${" b".repeat(2000)}`;
	const around = aroundSentence(text, "All tests pass.");
	assert.ok(around.includes("All tests pass."));
	assert.ok(around.length < 1300);
});
