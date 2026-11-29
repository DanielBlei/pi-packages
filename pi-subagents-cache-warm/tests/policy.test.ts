import assert from "node:assert/strict"
import test from "node:test"
import {
	decide,
	effectiveDeadline,
	lastPromptTokens,
	PI_IDLE_LIMIT_MS,
	warmConfirmed,
	warmsSinceLastRequest,
	type DecisionInput,
	type EntryLike,
} from "../extensions/policy.ts"

const NOW = 1_000_000_000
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
}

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
		[{ spent: 1, activeSubagents: 0 }, { action: "pass", reason: "no-subagents" }],
		[{ warmCost: 0, missCost: 0 }, { action: "warm" }],
	]
	for (const [patch, expected] of cases) {
		assert.deepEqual(decide({ ...base, ...patch }), expected, JSON.stringify(patch))
	}
})

test("tooCostly: an unpriced miss is still a miss", () => {
	// pi reports no miss cost for a model it cannot price, so any priced warm
	// already costs more than the miss it avoids.
	assert.deepEqual(decide({ ...base, missCost: 0 }), { action: "stop", reason: "costly" })
	assert.deepEqual(decide({ ...base, warmCost: 0, missCost: 0 }), { action: "warm" })
})

test("effectiveDeadline: the earlier of our cap and pi's 30 minutes", () => {
	assert.deepEqual(effectiveDeadline(0, 30), { at: PI_IDLE_LIMIT_MS, by: "pi" })
	assert.deepEqual(effectiveDeadline(0, 10), { at: 10 * 60_000, by: "cap" })
})

const assistant = (input: number, cacheRead: number, cacheWrite: number): EntryLike => ({
	type: "message",
	message: { role: "assistant", usage: { input, cacheRead, cacheWrite } },
})
const warm = (id: string, cacheRead: number): EntryLike => ({
	type: "usage",
	id,
	kind: "cache_warm",
	usage: { input: 10, cacheRead, cacheWrite: 0, cost: { total: 0.004 } },
})

test("warms are counted only after the last real assistant message", () => {
	const entries = [assistant(100, 0, 20_000), warm("w1", 20_000), assistant(500, 20_000, 100), warm("w2", 20_500), warm("w3", 20_500)]
	assert.deepEqual(
		warmsSinceLastRequest(entries).map((entry) => entry.id),
		["w2", "w3"],
	)
	assert.equal(lastPromptTokens(entries), 20_600)
})

test("warmConfirmed: at least half the prompt from cache; unknown prompt is not held against it", () => {
	assert.equal(warmConfirmed({ cacheRead: 19_000 }, 20_000), true)
	assert.equal(warmConfirmed({ cacheRead: 0 }, 20_000), false)
	assert.equal(warmConfirmed({ cacheRead: 0 }, 0), true)
})
