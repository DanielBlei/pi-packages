import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../extensions/config.ts";
import {
	dollars,
	formatKeptWarm,
	formatMissCause,
	formatNoLifetime,
	formatStatus,
	formatStatusLine,
	formatStopped,
	formatWarmed,
	formatWarmerDead,
	PLAIN,
} from "../extensions/notices.ts";
import type { Warmability } from "../extensions/notices.ts";

test("dollars: three decimals, more for tiny amounts", () => {
	assert.equal(dollars(0.62), "$0.620");
	assert.equal(dollars(0.0042), "$0.0042");
	assert.equal(dollars(0), "$0.000");
});

test("per-warm notice names the reason and the running total", () => {
	assert.equal(
		formatWarmed({ subagents: 2, cost: 0.004, warms: 3, total: 0.012, ratio: 0.97 }),
		"Cache warmed for 2 subagents: $0.004, read 97% (3 warms, $0.012 so far)",
	);
	assert.equal(
		formatWarmed({ subagents: 0, cost: 0.004, warms: 1, total: 0.004 }),
		"Cache warmed while idle: $0.004 (1 warm, $0.004 so far)",
	);
});

test("kept-warm summary: hit with avoided miss, or a miss", () => {
	assert.equal(
		formatKeptWarm({ warms: 3, total: 0.012, ratio: 0.94, missCost: 0.62, hit: true }),
		"Cache kept warm: 3 warms $0.012, read 94% from cache, avoided ≈ $0.620 miss",
	);
	assert.equal(
		formatKeptWarm({ warms: 1, total: 0.004, ratio: 0.02, missCost: 0.62, hit: false }),
		"Cache kept warm but the next turn missed: 1 warm $0.004, read 2% from cache",
	);
});

test("stopped notice names the limit that applied", () => {
	assert.equal(formatStopped("pi-limit", 0.024, DEFAULT_CONFIG), "Cache warming stopped: pi 30m idle limit, spent $0.024");
	assert.equal(formatStopped("cap", 0.008, { ...DEFAULT_CONFIG, capMinutes: 10 }), "Cache warming stopped: cap 10m, spent $0.008");
});

test("status line", () => {
	const at = new Date(2026, 0, 1, 14, 32).getTime();
	assert.equal(
		formatStatusLine({ subagents: 2, warms: 3, total: 0.04, deadline: { at, by: "pi" } }),
		"cache warm · 2 subagents · 3 warms $0.040 · stops 14:32 (pi 30m limit)",
	);
});

test("no-lifetime fix names the model and the tier", () => {
	const text = formatNoLifetime("openai/gpt-5.5", "short");
	assert.match(text, /models\.json/);
	assert.match(
		text,
		/\{ "providers": \{ "openai": \{ "modelOverrides": \{ "gpt-5\.5": \{ "promptCache": \{ "short": 300 \} \} \} \} \} \}/,
	);
	// A gateway model id with a slash stays whole.
	assert.match(
		formatNoLifetime("openrouter/anthropic/claude-x", "long"),
		/"openrouter": \{ "modelOverrides": \{ "anthropic\/claude-x": \{ "promptCache": \{ "long": 3600 \}/,
	);
	assert.match(text, /PI_CACHE_RETENTION=long/);
});

test("the long tier is not offered as the fix for a missing long lifetime", () => {
	assert.match(formatNoLifetime("openai/gpt-test", "short"), /PI_CACHE_RETENTION=long/);
	assert.doesNotMatch(formatNoLifetime("openai/gpt-test", "long"), /PI_CACHE_RETENTION/);
});

const warmable: Warmability = { state: "warmable", ttlSeconds: 300, tier: "short" };

const status = (patch: Record<string, unknown>) =>
	formatStatus(
		{
			config: DEFAULT_CONFIG,
			piMode: "idle",
			piNotices: false,
			modelKey: "p/m",
			warmability: warmable,
			active: 0,
			source: "rpc",
			forcing: false,
			warms: 0,
			total: 0,
			deadline: undefined,
			file: "/tmp/pi-subagents-cache-warm.json",
			fileExists: true,
			cacheTier: "short",
			cacheTtlSeconds: 300,
			cacheExpiresAt: undefined,
			cacheOtherModel: false,
			atRisk: undefined,
			atRiskCertain: false,
			silentSince: undefined,
			...patch,
		},
		PLAIN,
	);

test("status: the file row appears only when the file exists", () => {
	assert.match(status({}), /file {10}\//);
	assert.doesNotMatch(status({ fileExists: false }), /file/);
});

test("status: no idle forcing row; the live row is warming now", () => {
	assert.doesNotMatch(status({}), /forcing/);
	const forcing = status({ forcing: true, warms: 2, total: 0.012, deadline: { at: new Date(2026, 0, 1, 14, 32).getTime(), by: "cap" } });
	assert.match(forcing, /warming now {3}2 warms, \$0\.012 since the last turn; stops 14:32 \(cap\)/);
});

test("status: the cache row counts down, reports expiry and cold models", () => {
	const expires = new Date();
	expires.setSeconds(expires.getSeconds() + 133);
	const text = status({ cacheExpiresAt: expires.getTime() });
	assert.match(text, /cache {9}short 300s — expires \d{2}:\d{2} \(in 2m 1[0-9]s\)/);
	const past = new Date();
	past.setMinutes(past.getMinutes() - 3);
	assert.match(status({ cacheExpiresAt: past.getTime() }), /cache {9}short 300s — expired 3m( 0s)? ago/);
	assert.match(status({ cacheExpiresAt: undefined, cacheOtherModel: true }), /cache {9}short 300s — cold: model changed/);
	// No request yet: no row.
	assert.doesNotMatch(status({ cacheExpiresAt: undefined }), /cache {9}/);
});

test("status: the cap row counts the warms the lifetime allows", () => {
	assert.match(
		status({}),
		/cap {11}30m — the most pi allows: it stops idle warming 30m after the last request — allows 6 forced warms at this cache lifetime/,
	);
	assert.match(
		status({ config: { ...DEFAULT_CONFIG, capMinutes: 4 } }),
		/allows no forced warm: the cap ends before pi's first refresh at 4m 30s/,
	);
	// The long tier is pi's design, not a problem to warn about.
	assert.doesNotMatch(status({ cacheTtlSeconds: 3600, cacheTier: "long" }), /allows no forced warm/);
});

test("status: pi warming notes for risk, silence and not-needed", () => {
	assert.match(status({ atRisk: 3, atRiskCertain: true }), /pi warming {4}idle — at risk: 3 custom messages in context \(pi#10956\)/);
	assert.match(
		status({ atRisk: 1, atRiskCertain: false }),
		/pi warming {4}idle — likely at risk: 1 custom message in context \(pi#10956\)/,
	);
	const since = new Date();
	since.setMinutes(since.getMinutes() - 2);
	assert.match(
		status({ silentSince: since.getTime() }),
		/pi warming {4}idle — silent since \d{2}:\d{2} \(pi's warmer stopped; see the notice\)/,
	);
	assert.match(
		status({ cacheTtlSeconds: 3600, cacheTier: "long", cacheExpiresAt: undefined }),
		/pi warming {4}idle — not needed — cache lifetime 60m outlasts pi's 30m idle limit/,
	);
});

test("dead-warmer warnings name the context entries and the fixes", () => {
	const entries = [
		{ type: "custom_message" as const, customType: "pi-keeper-mode" },
		{ type: "custom_message" as const, customType: "subagent-notify" },
		{ type: "custom_message" as const, customType: "subagent-notify" },
		{ type: "compaction" as const },
	];
	assert.equal(
		formatWarmerDead(entries, "p/m"),
		[
			"pi-subagents-cache-warm: pi's cache warmer went silent on p/m: no warming decision since the last turn.",
			"The context holds pi-keeper-mode, subagent-notify, a compaction — likely pi#10956: any turn_end handler plus a custom message in context stops pi's warmer.",
			[
				"Fixes:",
				"  - PI_CACHE_RETENTION=long (1h cache: waits under an hour stop missing; each write costs 2x input)",
				"  - upgrade pi once earendil-works/pi#10956 ships a release",
			].join("\n"),
		].join("\n"),
	);
	assert.equal(formatMissCause(), "Cache miss cause: pi's warmer stopped silently (pi#10956); see /subagents-cache-warm");
});

test("status: not-replayable warmability", () => {
	const text = formatStatus(
		{
			config: DEFAULT_CONFIG,
			piMode: "idle",
			piNotices: false,
			modelKey: "p/m",
			warmability: { state: "not-replayable" },
			active: 0,
			source: "rpc",
			forcing: false,
			warms: 0,
			total: 0,
			deadline: undefined,
			file: "/tmp/pi-subagents-cache-warm.json",
			fileExists: false,
			cacheTier: undefined,
			cacheTtlSeconds: undefined,
			cacheExpiresAt: undefined,
			cacheOtherModel: false,
			atRisk: undefined,
			atRiskCertain: false,
			silentSince: undefined,
		},
		PLAIN,
	);
	assert.match(text, /not warmable by pi — thinking without adaptive mode: pi cannot replay the request safely/);
});
