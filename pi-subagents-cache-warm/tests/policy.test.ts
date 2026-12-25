import assert from "node:assert/strict";
import test from "node:test";
import {
	cacheExpiresAt,
	contextCustomEntries,
	decide,
	effectiveDeadline,
	forcedWarmsAllowed,
	lastCacheTouch,
	lastPromptTokens,
	missedCache,
	PI_IDLE_LIMIT_MS,
	piWarmsAtLifetime,
	warmConfirmed,
	warmsSinceLastRequest,
	WARM_DELAY_MS,
	type DecisionInput,
	type EntryLike,
} from "../extensions/policy.ts";

const NOW = 1_000_000_000;
const base: DecisionInput = {
	mode: "subagents",
	idle: true,
	now: NOW,
	lastRequestAt: NOW - 5 * 60_000,
	capMinutes: 30,
	unconfirmed: false,
	activeSubagents: 1,
	smartSaving: true,
	spent: 0,
	warmCost: 0.006,
	missCost: 0.075,
};

test("decide: the table", () => {
	const cases: [Partial<DecisionInput>, ReturnType<typeof decide>][] = [
		[{}, { action: "warm" }],
		[{ mode: "off" }, { action: "pass", reason: "off" }],
		[{ idle: false }, { action: "pass", reason: "streaming" }],
		[{ lastRequestAt: undefined }, { action: "pass", reason: "no-request" }],
		[{ capMinutes: 5 }, { action: "pass", reason: "cap" }],
		[{ unconfirmed: true }, { action: "pass", reason: "unconfirmed" }],
		[{ activeSubagents: 0 }, { action: "pass", reason: "no-subagents" }],
		[{ mode: "on", activeSubagents: 0 }, { action: "warm" }],
		[{ spent: 0.068 }, { action: "warm" }],
		[{ spent: 0.069 }, { action: "stop", reason: "costly" }],
		[{ warmCost: 0.075 }, { action: "stop", reason: "costly" }],
		[{ spent: 1, smartSaving: false }, { action: "warm" }],
		[
			{ spent: 1, activeSubagents: 0 },
			{ action: "pass", reason: "no-subagents" },
		],
		[{ warmCost: 0, missCost: 0 }, { action: "warm" }],
	];
	for (const [patch, expected] of cases) {
		assert.deepEqual(decide({ ...base, ...patch }), expected, JSON.stringify(patch));
	}
});

test("tooCostly: an unpriced miss is still a miss", () => {
	// pi reports no miss cost for a model it cannot price, so any priced warm
	// already costs more than the miss it avoids.
	assert.deepEqual(decide({ ...base, missCost: 0 }), { action: "stop", reason: "costly" });
	assert.deepEqual(decide({ ...base, warmCost: 0, missCost: 0 }), { action: "warm" });
});

test("effectiveDeadline: the earlier of our cap and pi's 30 minutes", () => {
	assert.deepEqual(effectiveDeadline(0, 30), { at: PI_IDLE_LIMIT_MS, by: "pi" });
	assert.deepEqual(effectiveDeadline(0, 10), { at: 10 * 60_000, by: "cap" });
});

const assistant = (input: number, cacheRead: number, cacheWrite: number): EntryLike => ({
	type: "message",
	message: { role: "assistant", usage: { input, cacheRead, cacheWrite } },
});
const warm = (id: string, cacheRead: number): EntryLike => ({
	type: "usage",
	id,
	kind: "cache_warm",
	usage: { input: 10, cacheRead, cacheWrite: 0, cost: { total: 0.004 } },
});

test("warms are counted only after the last real assistant message", () => {
	const entries = [assistant(100, 0, 20_000), warm("w1", 20_000), assistant(500, 20_000, 100), warm("w2", 20_500), warm("w3", 20_500)];
	assert.deepEqual(
		warmsSinceLastRequest(entries).map((entry) => entry.id),
		["w2", "w3"],
	);
	assert.equal(lastPromptTokens(entries), 20_600);
});

test("warmConfirmed: at least half the prompt from cache; unknown prompt is not held against it", () => {
	assert.equal(warmConfirmed({ cacheRead: 19_000 }, 20_000), true);
	assert.equal(warmConfirmed({ cacheRead: 0 }, 20_000), false);
	assert.equal(warmConfirmed({ cacheRead: 0 }, 0), true);
});

test("WARM_DELAY_MS mirrors pi-ai: min(0.9·ttl, ttl−10s)", () => {
	// 300s TTL: min(270s, 290s) = 270s, pi's first refresh 4m30s after the request.
	assert.equal(WARM_DELAY_MS(300), 270_000);
	assert.equal(WARM_DELAY_MS(3600), 3_240_000);
	assert.equal(WARM_DELAY_MS(20), 10_000);
	assert.equal(WARM_DELAY_MS(10), undefined);
	assert.equal(WARM_DELAY_MS(5), undefined);
});

test("piWarmsAtLifetime: the long tier outlasts pi's idle limit", () => {
	assert.equal(piWarmsAtLifetime(300), true);
	assert.equal(piWarmsAtLifetime(3600), false);
});

test("cacheExpiresAt and forcedWarmsAllowed", () => {
	assert.equal(cacheExpiresAt(1_000, 300), 301_000);
	// 5m cap at a 300s TTL: the first refresh is due at 4m20s, so exactly one warm fits.
	assert.equal(forcedWarmsAllowed(5, 300), 1);
	assert.equal(forcedWarmsAllowed(30, 300), 6);
	assert.equal(forcedWarmsAllowed(4, 300), 0);
	assert.equal(forcedWarmsAllowed(30, 3600), 0);
});

test("contextCustomEntries: custom messages, compactions and branch summaries, nothing else", () => {
	const entries: EntryLike[] = [
		{ type: "message", message: { role: "user" } },
		{ type: "custom", customType: "pi-keeper-permission" },
		{ type: "custom_message", customType: "subagent-notify" },
		{ type: "message", message: { role: "assistant" } },
		{ type: "custom_message", customType: "pi-keeper-mode" },
		{ type: "usage", kind: "cache_warm" },
		{ type: "compaction" },
		{ type: "branch_summary" },
	];
	assert.deepEqual(contextCustomEntries(entries), [
		{ type: "custom_message", customType: "subagent-notify" },
		{ type: "custom_message", customType: "pi-keeper-mode" },
		{ type: "compaction" },
		{ type: "branch_summary" },
	]);
	assert.deepEqual(contextCustomEntries([]), []);
});

const stamped = (entry: EntryLike, patch: Partial<EntryLike>): EntryLike => ({ ...entry, ...patch });

test("lastCacheTouch: latest of the matching assistant and warm, by model or responseModel", () => {
	const entries: EntryLike[] = [
		stamped(assistant(100, 0, 20_000), {
			message: {
				role: "assistant",
				usage: { input: 100, cacheRead: 0, cacheWrite: 20_000 },
				provider: "p",
				model: "m",
				stopReason: "stop",
				timestamp: 1_000,
			},
		}),
		stamped(assistant(50, 20_000, 100), {
			message: {
				role: "assistant",
				usage: { input: 50, cacheRead: 20_000, cacheWrite: 100 },
				provider: "p",
				model: "requested",
				responseModel: "responded",
				stopReason: "stop",
				timestamp: 2_000,
			},
		}),
		stamped(warm("w1", 20_000), { kind: "cache_warm", provider: "p", model: "responded", timestamp: "1970-01-01T00:00:03.000Z" }),
		stamped(warm("w2", 20_000), { kind: "cache_warm", provider: "p", model: "other", timestamp: "1970-01-01T00:00:09.000Z" }),
		stamped(assistant(10, 0, 5), {
			message: {
				role: "assistant",
				usage: { input: 10, cacheRead: 0, cacheWrite: 5 },
				provider: "p",
				model: "other",
				stopReason: "error",
				timestamp: 9_000,
			},
		}),
	];
	// The warm with the aliased id matches through responseModel; the other model's does not.
	// otherModel follows the newest successful assistant, wherever it ran.
	assert.deepEqual(lastCacheTouch(entries, "p/m"), { at: 1_000, otherModel: true });
	assert.deepEqual(lastCacheTouch(entries, "p/requested"), { at: 2_000, otherModel: false });
	assert.deepEqual(lastCacheTouch(entries, "p/responded"), { at: 3_000, otherModel: false });
	assert.deepEqual(lastCacheTouch(entries, "p/other"), { at: 9_000, otherModel: true });
	assert.deepEqual(lastCacheTouch(entries, "p/never"), { at: undefined, otherModel: true });
});

test("lastCacheTouch survives a resume: read from the branch alone", () => {
	const entries: EntryLike[] = [
		stamped(assistant(100, 0, 20_000), {
			message: {
				role: "assistant",
				usage: { input: 100, cacheRead: 0, cacheWrite: 20_000 },
				provider: "p",
				model: "m",
				stopReason: "stop",
				timestamp: 5_000,
			},
		}),
	];
	assert.deepEqual(lastCacheTouch(entries, "p/m"), { at: 5_000, otherModel: false });
	assert.deepEqual(lastCacheTouch([], "p/m"), { at: undefined, otherModel: false });
});

test("missedCache: pi's own miss notice, closely enough to attach a cause", () => {
	const before: EntryLike[] = [
		stamped(assistant(100, 60_000, 0), {
			message: {
				role: "assistant",
				usage: { input: 100, cacheRead: 60_000, cacheWrite: 0 },
				provider: "p",
				model: "m",
				stopReason: "stop",
				timestamp: 1_000,
			},
		}),
	];
	// Full miss after a cached turn.
	assert.equal(missedCache(before, { input: 4, cacheRead: 0, cacheWrite: 60_000 }), true);
	// A hit.
	assert.equal(missedCache(before, { input: 4, cacheRead: 60_000, cacheWrite: 100 }), false);
	// Below the noise floor.
	assert.equal(missedCache(before, { input: 4, cacheRead: 59_500, cacheWrite: 500 }), false);
	// A provider that never reports caching says nothing.
	const cold: EntryLike[] = [
		stamped(assistant(100, 0, 0), {
			message: {
				role: "assistant",
				usage: { input: 61_000, cacheRead: 0, cacheWrite: 0 },
				provider: "p",
				model: "m",
				stopReason: "stop",
				timestamp: 1_000,
			},
		}),
	];
	assert.equal(missedCache(cold, { input: 61_000, cacheRead: 0, cacheWrite: 0 }), false);
	// A warm entry counts as reported cache activity.
	assert.equal(missedCache([...cold, warm("w", 60_000)], { input: 61_000, cacheRead: 0, cacheWrite: 0 }), true);
	// No previous prompt says nothing.
	assert.equal(missedCache([], { input: 4, cacheRead: 0, cacheWrite: 60_000 }), false);
});
