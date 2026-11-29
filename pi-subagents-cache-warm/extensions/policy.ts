// The decision, kept pure so it can be table-tested.
//
// pi's CacheWarmer asks `cache_warming_decision` before every refresh
// (pi-coding-agent dist/core/cache-warmer.js, refresh()). We either force
// "warm" or pass, which leaves pi's own action in place. We return "stop" only
// for smart saving: it ends pi's run until the next real request, so pi cannot
// keep spending on its own either.

import type { WarmMode } from "./config.ts"

/** pi stops idle warming this long after the start of the last real request (pi-ai CACHE_WARMING_MAX_IDLE_AGE_MS). */
export const PI_IDLE_LIMIT_MINUTES = 30
export const PI_IDLE_LIMIT_MS = PI_IDLE_LIMIT_MINUTES * 60_000
/** A forced warm whose cache read covers less than this share of the prompt did not hit the cache. */
export const CONFIRM_RATIO = 0.5
/** Forced decisions in a row that left no usage entry before the model counts as unconfirmed. */
export const MAX_MISSING_WARMS = 2

export type PassReason = "off" | "streaming" | "cap" | "unconfirmed" | "no-subagents" | "no-request"

export type Decision = { action: "warm" } | { action: "stop"; reason: "costly" } | { action: "pass"; reason: PassReason }

export interface DecisionInput {
	mode: WarmMode
	idle: boolean
	now: number
	/** Start of the last real main-agent request (turn), if any. */
	lastRequestAt: number | undefined
	capMinutes: number
	unconfirmed: boolean
	activeSubagents: number
	smartSaving: boolean
	/** Dollars already paid for warms since the last real request. */
	spent: number
	/** pi's price for the next warm. */
	warmCost: number
	/** pi's estimate of what a cache miss costs over a hit. */
	missCost: number
}

export function decide(input: DecisionInput): Decision {
	if (input.mode === "off") return { action: "pass", reason: "off" }
	if (!input.idle) return { action: "pass", reason: "streaming" }
	if (input.lastRequestAt === undefined) return { action: "pass", reason: "no-request" }
	if (capReached(input.now, input.lastRequestAt, input.capMinutes)) return { action: "pass", reason: "cap" }
	if (input.unconfirmed) return { action: "pass", reason: "unconfirmed" }
	if (input.mode === "subagents" && input.activeSubagents <= 0) return { action: "pass", reason: "no-subagents" }
	if (input.smartSaving && tooCostly(input.spent, input.warmCost, input.missCost)) return { action: "stop", reason: "costly" }
	return { action: "warm" }
}

/** Whether one more warm brings the spend up to the miss it avoids. Unpriced models never count. */
export function tooCostly(spent: number, warmCost: number, missCost: number): boolean {
	return warmCost > 0 && spent + warmCost >= missCost
}

export function capReached(now: number, lastRequestAt: number, capMinutes: number): boolean {
	return now - lastRequestAt >= capMinutes * 60_000
}

/** When forced warming must end: our cap or pi's 30-minute idle limit, whichever is first. */
export function effectiveDeadline(lastRequestAt: number, capMinutes: number): { at: number; by: "cap" | "pi" } {
	const pi = lastRequestAt + PI_IDLE_LIMIT_MS
	const cap = lastRequestAt + capMinutes * 60_000
	return cap < pi ? { at: cap, by: "cap" } : { at: pi, by: "pi" }
}

// --- Session entries -------------------------------------------------------

/** The subset of pi's session entries this extension reads. */
export interface EntryLike {
	type: string
	id?: string
	kind?: string
	note?: string
	usage?: UsageLike
	message?: { role?: string; usage?: UsageLike; provider?: string; model?: string }
}

export interface UsageLike {
	input?: number
	cacheRead?: number
	cacheWrite?: number
	cost?: { total?: number }
}

export function promptTokens(usage: UsageLike | undefined): number {
	if (!usage) return 0
	return (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
}

export function cost(usage: UsageLike | undefined): number {
	const total = usage?.cost?.total
	return typeof total === "number" && Number.isFinite(total) ? total : 0
}

export function isAssistant(entry: EntryLike): boolean {
	return entry.type === "message" && entry.message?.role === "assistant"
}

export function isCacheWarm(entry: EntryLike): boolean {
	return entry.type === "usage" && entry.kind === "cache_warm"
}

/** Index of the last real assistant message, or -1. */
export function lastAssistantIndex(entries: readonly EntryLike[]): number {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (isAssistant(entries[index])) return index
	}
	return -1
}

/** Prompt size of the last real request on the branch, the same measure pi's warmer uses. */
export function lastPromptTokens(entries: readonly EntryLike[]): number {
	const index = lastAssistantIndex(entries)
	return index < 0 ? 0 : promptTokens(entries[index].message?.usage)
}

/** `cache_warm` entries written after the last real assistant message. */
export function warmsSinceLastRequest(entries: readonly EntryLike[]): EntryLike[] {
	const start = lastAssistantIndex(entries) + 1
	return entries.slice(start).filter(isCacheWarm)
}

/** Share of the prompt a warm read from cache; undefined when the prompt size is unknown. */
export function readRatio(usage: UsageLike | undefined, prompt: number): number | undefined {
	if (prompt <= 0) return undefined
	return (usage?.cacheRead ?? 0) / prompt
}

/** Whether a warm shows the cache was really kept. Unknown prompt size counts as confirmed. */
export function warmConfirmed(usage: UsageLike | undefined, prompt: number): boolean {
	const ratio = readRatio(usage, prompt)
	return ratio === undefined || ratio >= CONFIRM_RATIO
}
