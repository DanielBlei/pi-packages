import assert from "node:assert/strict"
import test from "node:test"
import { DEFAULT_CONFIG } from "../extensions/config.ts"
import { dollars, formatKeptWarm, formatNoLifetime, formatStatusLine, formatStopped, formatWarmed } from "../extensions/notices.ts"

test("dollars: three decimals, more for tiny amounts", () => {
	assert.equal(dollars(0.62), "$0.620")
	assert.equal(dollars(0.0042), "$0.0042")
	assert.equal(dollars(0), "$0.000")
})

test("per-warm notice names the reason and the running total", () => {
	assert.equal(
		formatWarmed({ subagents: 2, cost: 0.004, warms: 3, total: 0.012, ratio: 0.97 }),
		"Cache warmed for 2 subagents: $0.004, read 97% (3 warms, $0.012 so far)",
	)
	assert.equal(formatWarmed({ subagents: 0, cost: 0.004, warms: 1, total: 0.004 }), "Cache warmed while idle: $0.004 (1 warm, $0.004 so far)")
})

test("kept-warm summary: hit with avoided miss, or a miss", () => {
	assert.equal(
		formatKeptWarm({ warms: 3, total: 0.012, ratio: 0.94, missCost: 0.62, hit: true }),
		"Cache kept warm: 3 warms $0.012, read 94% from cache, avoided ≈ $0.620 miss",
	)
	assert.equal(
		formatKeptWarm({ warms: 1, total: 0.004, ratio: 0.02, missCost: 0.62, hit: false }),
		"Cache kept warm but the next turn missed: 1 warm $0.004, read 2% from cache",
	)
})

test("stopped notice names the limit that applied", () => {
	assert.equal(formatStopped("pi-limit", 0.024, DEFAULT_CONFIG), "Cache warming stopped: pi 30m idle limit, spent $0.024")
	assert.equal(formatStopped("cap", 0.008, { ...DEFAULT_CONFIG, capMinutes: 10 }), "Cache warming stopped: cap 10m, spent $0.008")
})

test("status line", () => {
	const at = new Date(2026, 0, 1, 14, 32).getTime()
	assert.equal(
		formatStatusLine({ subagents: 2, warms: 3, total: 0.04, deadline: { at, by: "pi" } }),
		"cache warm · 2 subagents · 3 warms $0.040 · stops 14:32 (pi 30m limit)",
	)
})

test("no-lifetime fix names the model and the tier", () => {
	const text = formatNoLifetime("openai/gpt-5.5", "short")
	assert.match(text, /models\.json/)
	assert.match(text, /\{ "providers": \{ "openai": \{ "modelOverrides": \{ "gpt-5\.5": \{ "promptCache": \{ "short": 300 \} \} \} \} \} \}/)
	// A gateway model id with a slash stays whole.
	assert.match(formatNoLifetime("openrouter/anthropic/claude-x", "long"), /"openrouter": \{ "modelOverrides": \{ "anthropic\/claude-x": \{ "promptCache": \{ "long": 3600 \}/)
	assert.match(text, /PI_CACHE_RETENTION=long/)
})

test("the long tier is not offered as the fix for a missing long lifetime", () => {
	assert.match(formatNoLifetime("openai/gpt-test", "short"), /PI_CACHE_RETENTION=long/)
	assert.doesNotMatch(formatNoLifetime("openai/gpt-test", "long"), /PI_CACHE_RETENTION/)
})
