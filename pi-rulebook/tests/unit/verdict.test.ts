/** The rulebook judge's pure parts: reading a reply and choosing the model (docs/adr/0002-rules-and-evidence.md, RB-8, RB-9). */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { judgeModelFor, judgeWarnings, readVerdict, resolveJudgeModel } from "../../extensions/verdict.ts";

// RB-8
test("a reply is a verdict only when it starts with yes or no", () => {
	assert.equal(readVerdict("yes"), true);
	assert.equal(readVerdict("  No."), false);
	assert.equal(readVerdict("**Yes**, it does"), true);
	for (const reply of ["", "maybe", "I think yes", "nope", "yesterday"]) assert.equal(readVerdict(reply), undefined, reply);
});

// RB-9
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

// RB-15
// RB-15
test("judge settings are checked: an unknown model, a model without credentials, a judge that is never asked", () => {
	const flash = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash" };
	const locked = { provider: "acme", id: "no-key" };
	const ctx = {
		model: { provider: "test", id: "session-model" },
		modelRegistry: {
			getAll: () => [flash, locked],
			find: (provider: string, id: string) => [flash, locked].find((m) => m.provider === provider && m.id === id),
			hasConfiguredAuth: (m: { id: string }) => m.id !== "no-key",
		},
	} as unknown as ExtensionContext;
	const judged = { name: "claims", file: "/rules/claims.md", judge: "evidence" as const, unlessRan: /npm test/ };
	assert.deepEqual(judgeWarnings([judged], ctx, "openrouter/deepseek/deepseek-v4.1-flash"), []);
	assert.match(judgeWarnings([judged], ctx, "nobody/knows").join("\n"), /judgeModel "nobody\/knows" is not a model pi knows/);
	assert.match(judgeWarnings([judged], ctx, "acme/no-key").join("\n"), /judgeModel "acme\/no-key" has no credentials/);
	assert.match(
		judgeWarnings([{ name: "lonely", file: "/rules/lonely.md", judge: "evidence" }], ctx, undefined).join("\n"),
		/lonely: judge: evidence has no effect without unless-ran/,
	);
	assert.match(
		judgeWarnings([{ ...judged, on: ["command"] }], ctx, undefined).join("\n"),
		/claims: judge: evidence has no effect on commands/,
	);
	assert.deepEqual(judgeWarnings([{ ...judged, on: ["reply", "command"] }], ctx, undefined), []);
	assert.deepEqual(
		judgeWarnings([{ name: "plain", file: "/rules/plain.md", judge: "off" }], ctx, "nobody/knows"),
		[],
		"no judged rule: the setting is not checked",
	);
});

// RB-17
// RB-17
test("a rule's own judge model comes first; an own model pi does not know is no model, never another provider", () => {
	const session = { provider: "test", id: "session-model" };
	const flash = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash" };
	const local = { provider: "ollama", id: "qwen3:1.7b" };
	const ctx = {
		model: session,
		modelRegistry: {
			getAll: () => [session, flash, local],
			find: (provider: string, id: string) => [session, flash, local].find((m) => m.provider === provider && m.id === id),
			hasConfiguredAuth: (m: { id: string }) => m.id !== "qwen3:1.7b",
		},
	} as unknown as ExtensionContext;
	const settings = {
		judgeModel: "openrouter/deepseek/deepseek-v4.1-flash",
		ruleJudgeModels: { "/r/own.md": "ollama/qwen3:1.7b", "/r/gone.md": "nobody/knows" },
	};
	assert.equal(judgeModelFor(ctx, "/r/own.md", settings), local);
	assert.equal(judgeModelFor(ctx, "/r/other.md", settings), flash, "no own entry: judgeModel");
	assert.equal(judgeModelFor(ctx, "/r/other.md", { judgeModel: undefined, ruleJudgeModels: {} }), session, "then the session's model");
	assert.equal(judgeModelFor(ctx, "/r/gone.md", settings), undefined, "an unknown own model: no model");

	const own = { name: "own", file: "/r/own.md", judge: "evidence", unlessRan: /npm test/ };
	const gone = { name: "gone", file: "/r/gone.md", judge: "evidence", unlessRan: /npm test/ };
	const off = { name: "off", file: "/r/gone.md", judge: "off" };
	const lines = judgeWarnings([own, gone], ctx, "nobody/global", settings.ruleJudgeModels).join("\n");
	assert.match(lines, /own: its judge model "ollama\/qwen3:1.7b" has no credentials/);
	assert.match(lines, /gone: its judge model "nobody\/knows" is not a model pi knows/);
	assert.doesNotMatch(lines, /judgeModel "nobody\/global"/, "every judged rule has its own model: the global one is not used");
	assert.deepEqual(
		judgeWarnings([off], ctx, undefined, settings.ruleJudgeModels),
		[],
		"an own model on a rule without a judge is not checked",
	);
});
