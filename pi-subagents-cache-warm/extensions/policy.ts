// The decision, kept pure so it can be table-tested.
//
// pi's CacheWarmer asks `cache_warming_decision` before every refresh
// (pi-coding-agent dist/core/cache-warmer.js, refresh()). We either force
// "warm" or pass, which leaves pi's own action in place. We return "stop" only
// for smart saving: it ends pi's run until the next real request, so pi cannot
// keep spending on its own either.

import type { WarmMode } from "./config.ts";

/** pi stops idle warming this long after the start of the last real request (pi-ai CACHE_WARMING_MAX_IDLE_AGE_MS). */
export const PI_IDLE_LIMIT_MINUTES = 30;
export const PI_IDLE_LIMIT_MS = PI_IDLE_LIMIT_MINUTES * 60_000;
/** A forced warm whose cache read covers less than this share of the prompt did not hit the cache. */
export const CONFIRM_RATIO = 0.5;
/** Forced decisions in a row that left no usage entry before the model counts as unconfirmed. */
export const MAX_MISSING_WARMS = 2;

export type PassReason = "off" | "streaming" | "cap" | "unconfirmed" | "no-subagents" | "no-request";

export type Decision = { action: "warm" } | { action: "stop"; reason: "costly" } | { action: "pass"; reason: PassReason };

export interface DecisionInput {
	mode: WarmMode;
	idle: boolean;
	now: number;
	/** Start of the last real main-agent request (turn), if any. */
	lastRequestAt: number | undefined;
	capMinutes: number;
	unconfirmed: boolean;
	activeSubagents: number;
	smartSaving: boolean;
	/** Dollars already paid for warms since the last real request. */
	spent: number;
	/** pi's price for the next warm. */
	warmCost: number;
	/** pi's estimate of what a cache miss costs over a hit. */
	missCost: number;
}

export function decide(input: DecisionInput): Decision {
	if (input.mode === "off") return { action: "pass", reason: "off" };
	if (!input.idle) return { action: "pass", reason: "streaming" };
	if (input.lastRequestAt === undefined) return { action: "pass", reason: "no-request" };
	if (capReached(input.now, input.lastRequestAt, input.capMinutes)) return { action: "pass", reason: "cap" };
	if (input.unconfirmed) return { action: "pass", reason: "unconfirmed" };
	if (input.mode === "subagents" && input.activeSubagents <= 0) return { action: "pass", reason: "no-subagents" };
	if (input.smartSaving && tooCostly(input.spent, input.warmCost, input.missCost)) return { action: "stop", reason: "costly" };
	return { action: "warm" };
}

/** Whether one more warm brings the spend up to the miss it avoids. Unpriced models never count. */
export function tooCostly(spent: number, warmCost: number, missCost: number): boolean {
	return warmCost > 0 && spent + warmCost >= missCost;
}

export function capReached(now: number, lastRequestAt: number, capMinutes: number): boolean {
	return now - lastRequestAt >= capMinutes * 60_000;
}

/** When forced warming must end: our cap or pi's 30-minute idle limit, whichever is first. */
export function effectiveDeadline(lastRequestAt: number, capMinutes: number): { at: number; by: "cap" | "pi" } {
	const pi = lastRequestAt + PI_IDLE_LIMIT_MS;
	const cap = lastRequestAt + capMinutes * 60_000;
	return cap < pi ? { at: cap, by: "cap" } : { at: pi, by: "pi" };
}

// --- Session entries -------------------------------------------------------

/** The subset of pi's session entries this extension reads. */
export interface EntryLike {
	type: string;
	id?: string;
	kind?: string;
	note?: string;
	customType?: string;
	/** ISO string on usage entries, milliseconds on messages. */
	timestamp?: string | number;
	provider?: string;
	model?: string;
	usage?: UsageLike;
	message?: {
		role?: string;
		usage?: UsageLike;
		provider?: string;
		model?: string;
		responseModel?: string;
		stopReason?: string;
		timestamp?: number;
	};
}

export interface UsageLike {
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

export function promptTokens(usage: UsageLike | undefined): number {
	if (!usage) return 0;
	return (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

export function cost(usage: UsageLike | undefined): number {
	const total = usage?.cost?.total;
	return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

export function isAssistant(entry: EntryLike): boolean {
	return entry.type === "message" && entry.message?.role === "assistant";
}

export function isCacheWarm(entry: EntryLike): boolean {
	return entry.type === "usage" && entry.kind === "cache_warm";
}

/** Index of the last real assistant message, or -1. */
export function lastAssistantIndex(entries: readonly EntryLike[]): number {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (isAssistant(entries[index])) return index;
	}
	return -1;
}

/** Prompt size of the last real request on the branch, the same measure pi's warmer uses. */
export function lastPromptTokens(entries: readonly EntryLike[]): number {
	const index = lastAssistantIndex(entries);
	return index < 0 ? 0 : promptTokens(entries[index].message?.usage);
}

/** `cache_warm` entries written after the last real assistant message. */
export function warmsSinceLastRequest(entries: readonly EntryLike[]): EntryLike[] {
	const start = lastAssistantIndex(entries) + 1;
	return entries.slice(start).filter(isCacheWarm);
}

/** Share of the prompt a warm read from cache; undefined when the prompt size is unknown. */
export function readRatio(usage: UsageLike | undefined, prompt: number): number | undefined {
	if (prompt <= 0) return undefined;
	return (usage?.cacheRead ?? 0) / prompt;
}

/** Whether a warm shows the cache was really kept. Unknown prompt size counts as confirmed. */
export function warmConfirmed(usage: UsageLike | undefined, prompt: number): boolean {
	const ratio = readRatio(usage, prompt);
	return ratio === undefined || ratio >= CONFIRM_RATIO;
}

// --- pi's warmer, mirrored --------------------------------------------------

/**
 * pi's delay before the first refresh of a cache entry. Must match pi-ai's
 * `getCacheWarmingDelayMs`: min(0.9 · ttl, ttl − 10s), undefined at ttl ≤ 10s.
 */
export function WARM_DELAY_MS(ttlSeconds: number): number | undefined {
	const ttlMs = ttlSeconds * 1000;
	if (ttlMs <= 10_000) return undefined;
	return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)));
}

/**
 * Whether pi's first refresh falls inside its 30-minute idle limit. False for
 * the 3600s long tier: pi by design never warms an idle wait there, so a silent
 * warmer is not a problem and must not be reported as one.
 */
export function piWarmsAtLifetime(ttlSeconds: number): boolean {
	const delay = WARM_DELAY_MS(ttlSeconds);
	return delay !== undefined && delay < PI_IDLE_LIMIT_MS;
}

/** How long after the expected first warm we still wait before calling silence. */
export const SILENCE_SLACK_MS = 30_000;

/** When the cache entry expires, counting from the last touch. */
export function cacheExpiresAt(lastTouchMs: number, ttlSeconds: number): number {
	return lastTouchMs + ttlSeconds * 1000;
}

/** How many forced warms the cap allows at this cache lifetime; 0 when the cap ends before the first refresh. */
export function forcedWarmsAllowed(capMinutes: number, ttlSeconds: number): number {
	const delay = WARM_DELAY_MS(ttlSeconds);
	if (delay === undefined) return 0;
	return Math.floor((capMinutes * 60_000) / delay);
}

/** A context entry whose re-projection breaks pi's warmer: custom messages, compactions, branch summaries. */
export interface ContextCustomEntry {
	type: "custom_message" | "compaction" | "branch_summary";
	customType?: string;
}

/**
 * The context entries that kill pi's idle warmer once any extension handles
 * `turn_end`: pi re-projects the context after every turn, and these entry
 * kinds become new objects, so the warmer's identity check fails.
 */
export function contextCustomEntries(entries: readonly EntryLike[]): ContextCustomEntry[] {
	const found: ContextCustomEntry[] = [];
	for (const entry of entries) {
		if (entry.type === "custom_message") found.push({ type: "custom_message", customType: entry.customType });
		else if (entry.type === "compaction" || entry.type === "branch_summary") found.push({ type: entry.type });
	}
	return found;
}

function timeOf(value: string | number | undefined): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isNaN(parsed) ? undefined : parsed;
	}
	return undefined;
}

function matchesModel(message: { provider?: string; model?: string; responseModel?: string }, modelKey: string | undefined): boolean {
	if (!message.provider || !modelKey) return false;
	return `${message.provider}/${message.model}` === modelKey || `${message.provider}/${message.responseModel}` === modelKey;
}

/** A finished assistant request pi could have cached: not failed, not aborted, with a prompt. */
function isSuccessfulAssistant(entry: EntryLike): boolean {
	const message = entry.message;
	return (
		entry.type === "message" &&
		message?.role === "assistant" &&
		message.stopReason !== "error" &&
		message.stopReason !== "aborted" &&
		promptTokens(message.usage) > 0
	);
}

export interface CacheTouch {
	/** When the cache was last written for this model; undefined when never. */
	at: number | undefined;
	/** True when the last successful request used another model. */
	otherModel: boolean;
}

/**
 * When the cache of `modelKey` was last touched, from the branch alone: the last
 * successful assistant message (its timestamp is message-completion time, up to
 * about a minute after the request started) or the latest warm entry, whichever
 * is later. Computed at status time so it survives a session resume.
 */
export function lastCacheTouch(entries: readonly EntryLike[], modelKey: string | undefined): CacheTouch {
	let at: number | undefined;
	let lastMatches = false;
	let sawAssistant = false;
	for (const entry of entries) {
		if (isSuccessfulAssistant(entry)) {
			sawAssistant = true;
			lastMatches = matchesModel(entry.message ?? {}, modelKey);
			if (lastMatches) {
				const time = entry.message?.timestamp;
				if (typeof time === "number" && Number.isFinite(time)) at = Math.max(at ?? 0, time);
			}
		} else if (isCacheWarm(entry) && entry.provider) {
			if (`${entry.provider}/${entry.model}` === modelKey) {
				const time = timeOf(entry.timestamp);
				if (time !== undefined) at = Math.max(at ?? 0, time);
			}
		}
	}
	return { at, otherModel: modelKey !== undefined && sawAssistant && !lastMatches };
}

/**
 * Whether a finished assistant turn missed the cache, mirroring pi's own miss
 * notice closely enough to attach a cause: a prompt, a previous prompt, cache
 * activity reported somewhere, and more than pi's 1024-token noise floor
 * re-billed. `entries` must not yet contain the turn's own message.
 */
export function missedCache(entries: readonly EntryLike[], usage: UsageLike): boolean {
	const prompt = promptTokens(usage);
	const prevPrompt = lastPromptTokens(entries);
	if (prompt <= 0 || prevPrompt <= 0) return false;
	const reported = (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) > 0;
	const prevReported =
		entries.some(isCacheWarm) ||
		entries.some((entry) => isAssistant(entry) && (entry.message?.usage?.cacheRead ?? 0) + (entry.message?.usage?.cacheWrite ?? 0) > 0);
	if (!reported && !prevReported) return false;
	return Math.min(prevPrompt, prompt) - (usage.cacheRead ?? 0) > 1024;
}
