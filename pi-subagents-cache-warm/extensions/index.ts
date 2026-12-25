// pi-subagents-cache-warm — keep the main agent's prompt cache warm while async
// pi-subagents run, so the turn that reads their answer hits the cache.
//
// This extension sends no requests of its own. pi's built-in CacheWarmer
// (pi-coding-agent dist/core/cache-warmer.js) already replays the last real
// request — the same model, context and options objects — with a one-token
// output cap, and records it as a `usage` entry that never enters the LLM
// context. While idle it assumes a 15% chance that the user continues and so
// often declines to warm. With a subagent running, an answer is close to
// certain, so this extension answers pi's `cache_warming_decision` event with
// "warm" for as long as one is active.
//
// Limits it cannot lift:
//   - pi stops idle warming 30 minutes after the start of the last real
//     request; the effective cap is min(our cap, 30 minutes);
//   - pi only warms models with a `promptCache` lifetime (Anthropic, Copilot
//     and Radius Claude out of the box); for others it prints the config fix.
//
// Commands:
//   /subagents-cache-warm          status; with arguments, change settings:
//                        [subagents|on|off] [cap <1-30>|cap max] [notices all|summary|off] [smart on|off]
//   /subagents-cache-warm-config   the settings panel

import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	applyEnv,
	CONFIG_HELP,
	configPath,
	configProblem,
	describeCap,
	envOverrides,
	loadConfig,
	MAX_CAP_MINUTES,
	MODES,
	NOTICE_LEVELS,
	parseCap,
	parseMode,
	parseNotices,
	parseSwitch,
	saveConfig,
	type WarmConfig,
} from "./config.ts";
import {
	describeCapLimit,
	describeMode,
	describeNotices,
	describeSmartSaving,
	formatKeptWarm,
	formatMissCause,
	formatNoLifetime,
	formatStatus,
	formatStatusLine,
	formatStopped,
	formatTooCostly,
	formatWarmed,
	formatWarmerDead,
	PLAIN,
	type StopReason,
	type Style,
	type Warmability,
} from "./notices.ts";
import {
	cacheExpiresAt,
	capReached,
	CONFIRM_RATIO,
	contextCustomEntries,
	cost,
	decide,
	effectiveDeadline,
	lastCacheTouch,
	lastPromptTokens,
	MAX_MISSING_WARMS,
	missedCache,
	PI_IDLE_LIMIT_MS,
	piWarmsAtLifetime,
	promptTokens,
	readRatio,
	SILENCE_SLACK_MS,
	WARM_DELAY_MS,
	type EntryLike,
	type UsageLike,
	warmConfirmed,
	warmsSinceLastRequest,
} from "./policy.ts";
import { type PanelResult, type PanelRow, settingsPanel } from "./panel.ts";
import { SubagentTracker } from "./subagents.ts";

const STATUS_KEY = "subagents-cache-warm";
/** How long after a forced decision to look for the warm's usage entry. */
const WARM_CHECK_DELAY_MS = 20_000;
/** pi-subagents emits `jobs-changed` about once a second per streaming run: coalesce the reads. */
const JOBS_REFRESH_MS = 250;
/** Grace after one cache lifetime before concluding pi's run ended without telling us. */
const WATCHDOG_GRACE_MS = 30_000;
const DEFAULT_TTL_SECONDS = 300;

/** What happened since the last real assistant message. */
interface Window {
	/** We forced at least one decision; a summary is due at the next real turn. */
	forced: boolean;
	/** The status line is up and forcing continues. */
	forcing: boolean;
	warms: number;
	total: number;
	seen: Set<string>;
	/** A forced decision whose usage entry has not been looked for yet. */
	pendingCheck: boolean;
	/** Forced decisions in a row that left no entry. */
	missing: number;
	/** Smart saving stopped warming; cleared by the next real turn. */
	costly: boolean;
	/** The model the forced warms were sent for: a later `/model` must not take their failure. */
	model?: string;
}

function emptyWindow(): Window {
	return { forced: false, forcing: false, warms: 0, total: 0, seen: new Set(), pendingCheck: false, missing: 0, costly: false };
}

export default function cacheWarm(pi: ExtensionAPI): void {
	let config: WarmConfig = applyEnv(loadConfig());
	let tracker: SubagentTracker | undefined;
	let sessionIds: (string | undefined)[] = [];
	let lastCtx: ExtensionContext | undefined;
	let lastRequestAt: number | undefined;
	let lastMissCost: number | undefined;
	let window = emptyWindow();
	/** Bumped whenever the window ends, so a decision that awaited cannot revive it. */
	let windowGen = 0;
	const unconfirmed = new Set<string>();
	const noticedNoLifetime = new Set<string>();
	let warnedPiMode = false;
	let checkTimer: ReturnType<typeof setTimeout> | undefined;
	let watchdog: ReturnType<typeof setTimeout> | undefined;
	let jobsTimer: ReturnType<typeof setTimeout> | undefined;
	let silenceTimer: ReturnType<typeof setTimeout> | undefined;
	/** When pi last asked for a warming decision; undefined before the first. */
	let lastDecisionAt: number | undefined;
	/** pi asked while idle since the last request, so its warmer outlived that turn and any silence after is pi's choice. */
	let askedWhileIdle = false;
	/** Context entries whose re-projection kills pi's warmer, set while the risk stands. */
	let atRiskCount: number | undefined;
	let silentSinceAt: number | undefined;
	/** An armed risk or a confirmed silence not yet explained at a miss. */
	let idleRisk = false;
	/** pi asked for a decision while a risk was armed: its warmer is alive, so it stays alive for the session. */
	let warmerHealthy = false;

	const clearTimers = () => {
		if (checkTimer) clearTimeout(checkTimer);
		if (watchdog) clearTimeout(watchdog);
		if (jobsTimer) clearTimeout(jobsTimer);
		if (silenceTimer) clearTimeout(silenceTimer);
		checkTimer = undefined;
		watchdog = undefined;
		jobsTimer = undefined;
		silenceTimer = undefined;
	};

	const piSettings = () => {
		try {
			const settings = pi.getSettings() as unknown as Record<string, unknown>;
			const notices = (settings.notices ?? {}) as Record<string, unknown>;
			return {
				mode: typeof settings.cacheWarming === "string" ? settings.cacheWarming : undefined,
				notices: notices.cacheWarming === true,
			};
		} catch {
			return { mode: undefined, notices: false };
		}
	};

	const notify = (ctx: ExtensionContext | undefined, message: string, type: "info" | "warning" = "info") => {
		if (!ctx?.hasUI) return;
		try {
			ctx.ui.notify(message, type);
		} catch {
			// A stale context after a session switch; nothing to show.
		}
	};

	const setStatus = (ctx: ExtensionContext | undefined, text: string | undefined) => {
		try {
			ctx?.ui.setStatus(STATUS_KEY, text);
		} catch {
			// A stale context after a session switch.
		}
	};

	const warmability = (ctx: ExtensionContext | undefined): Warmability => {
		const model = ctx?.model as
			| {
					provider?: string;
					id?: string;
					api?: string;
					reasoning?: boolean;
					compat?: { forceAdaptiveThinking?: boolean };
					promptCache?: { short?: number; long?: number };
			  }
			| undefined;
		if (!model?.provider || !model.id) return { state: "no-model" };
		if (unconfirmed.has(modelKey(model))) return { state: "unconfirmed" };
		// pi refuses to replay a request whose thinking budget derives from maxTokens
		// (pi-ai isCacheWarmingReplayable), so it can never warm this model while
		// thinking is on and the provider needs adaptive thinking forced.
		if (
			model.api === "anthropic-messages" &&
			model.reasoning === true &&
			ctx?.thinkingLevel !== "off" &&
			model.compat?.forceAdaptiveThinking !== true
		) {
			return { state: "not-replayable" };
		}
		const tier = process.env.PI_CACHE_RETENTION === "long" ? "long" : "short";
		const ttl = model.promptCache?.[tier];
		if (typeof ttl !== "number" || ttl <= 0) return { state: "no-lifetime", tier };
		return { state: "warmable", ttlSeconds: ttl, tier };
	};

	const currentKey = (ctx: ExtensionContext | undefined): string | undefined => {
		const model = ctx?.model as { provider?: string; id?: string } | undefined;
		return model?.provider && model.id ? modelKey(model) : undefined;
	};

	const deadline = () => (lastRequestAt === undefined ? undefined : effectiveDeadline(lastRequestAt, config.capMinutes));

	/** The session branch, or nothing when the context is stale. */
	const branchOf = (ctx: ExtensionContext | undefined): EntryLike[] => {
		try {
			return ctx?.sessionManager.getBranch() as unknown as EntryLike[];
		} catch {
			return [];
		}
	};

	/** Whether pi-subagents answered or was seen on the bus: it always registers a turn_end handler. */
	const turnEndHandlerDetected = () => tracker !== undefined && (tracker.rpcAvailable || tracker.cached().source === "events");

	const clearSilenceTimer = () => {
		if (silenceTimer) clearTimeout(silenceTimer);
		silenceTimer = undefined;
	};

	/** Forget the dead-warmer risk entirely: the context or the model changed, or pi's run legitimately ended. */
	const clearIdleRisk = () => {
		clearSilenceTimer();
		atRiskCount = undefined;
		silentSinceAt = undefined;
		idleRisk = false;
	};

	/**
	 * Watch for pi's warmer dying silently (pi#10956): any turn_end handler plus a
	 * custom message in the context makes pi stop the warmer before it ever asks
	 * for a decision. Armed at run end and at subagent start while idle; every
	 * decision re-anchors it, and a legitimate stop clears it.
	 */
	const armDeadWarmerWatch = (ctx: ExtensionContext | undefined) => {
		if (!ctx || config.mode === "off" || silenceTimer !== undefined || atRiskCount !== undefined) return;
		if (warmerHealthy || askedWhileIdle) return;
		const piMode = piSettings().mode;
		if (piMode === "off" || piMode === "streaming") return;
		const ability = warmability(ctx);
		if (ability.state !== "warmable" || !piWarmsAtLifetime(ability.ttlSeconds)) return;
		if (lastRequestAt === undefined) return;
		if (config.mode === "subagents" && (tracker?.cached().count ?? 0) === 0) return;
		const customs = contextCustomEntries(branchOf(ctx));
		if (customs.length === 0) return;
		atRiskCount = customs.length;
		idleRisk = true;
		armSilenceTimer(ctx, ability.ttlSeconds);
	};

	/** The silence timer: fires when pi's next warming decision is overdue. */
	const armSilenceTimer = (ctx: ExtensionContext, ttlSeconds: number) => {
		clearSilenceTimer();
		const delay = WARM_DELAY_MS(ttlSeconds);
		if (delay === undefined) return;
		const from = Math.max(lastRequestAt ?? 0, lastDecisionAt ?? 0);
		const wait = from + delay + SILENCE_SLACK_MS - Date.now();
		silenceTimer = setTimeout(
			() => {
				silenceTimer = undefined;
				// While forcing, the armTimers watchdog already reports a dead warmer.
				if (window.forcing || !idleRisk || silentSinceAt !== undefined) return;
				silentSinceAt = Date.now();
				notify(lastCtx ?? ctx, formatWarmerDead(contextCustomEntries(branchOf(lastCtx ?? ctx)), currentKey(lastCtx ?? ctx)), "warning");
			},
			Math.max(0, wait),
		);
		silenceTimer.unref?.();
	};

	const refreshStatusLine = (ctx: ExtensionContext | undefined) => {
		const until = deadline();
		if (!window.forcing || !until) {
			setStatus(ctx, undefined);
			return;
		}
		setStatus(
			ctx,
			formatStatusLine({ subagents: tracker?.cached().count ?? 0, warms: window.warms, total: window.total, deadline: until }),
		);
	};

	/** End forcing. Warms done so far stay counted for the summary at the next real turn. */
	const stopForcing = (ctx: ExtensionContext | undefined, reason: StopReason) => {
		if (!window.forcing) return;
		window.forcing = false;
		clearTimers();
		setStatus(ctx, undefined);
		// The wake-up turn right after a subagent finishes reports the result; a
		// separate "stopped" line would only repeat it.
		if (reason === "no-subagents" || config.notices === "off") return;
		notify(ctx, formatStopped(reason, window.total, config, currentKey(ctx)));
	};

	/** Dollars paid for warms since the last real request, pi's own included. */
	const spentSinceRequest = (ctx: ExtensionContext): number => {
		try {
			const entries = ctx.sessionManager.getBranch() as unknown as EntryLike[];
			return warmsSinceLastRequest(entries).reduce((sum, entry) => sum + cost(entry.usage), 0);
		} catch {
			return window.total;
		}
	};

	const markUnconfirmed = (ctx: ExtensionContext | undefined, why: string) => {
		const key = window.model ?? currentKey(ctx);
		if (!key || unconfirmed.has(key)) return;
		unconfirmed.add(key);
		notify(ctx, `pi-subagents-cache-warm: ${why} on ${key}; no more forced warms for it this session.`, "warning");
		stopForcing(ctx, "unconfirmed");
	};

	/**
	 * Account for warm entries written since the last real turn, and confirm they hit the cache.
	 * `atDecision`: pi is asking about its next refresh, so the previous one has finished and
	 * written its entry if it was going to. Only then does a missing entry count; a timer check
	 * may simply come before a slow provider answers.
	 */
	const checkWarms = (ctx: ExtensionContext | undefined, announce: boolean, atDecision = false) => {
		if (!ctx) return;
		let entries: EntryLike[];
		try {
			entries = ctx.sessionManager.getBranch() as unknown as EntryLike[];
		} catch {
			return;
		}
		const prompt = lastPromptTokens(entries);
		const fresh = warmsSinceLastRequest(entries).filter((entry) => !window.seen.has(entryKey(entry)));
		if (fresh.length === 0) {
			if (!atDecision) return;
			const wasPending = window.pendingCheck;
			window.pendingCheck = false;
			if (wasPending && window.forced) {
				window.missing += 1;
				if (window.missing >= MAX_MISSING_WARMS) markUnconfirmed(ctx, "forced warms left no usage record");
			}
			return;
		}
		window.pendingCheck = false;
		window.missing = 0;
		for (const entry of fresh) {
			window.seen.add(entryKey(entry));
			if (!window.forced) continue;
			window.warms += 1;
			window.total += cost(entry.usage);
			const ratio = readRatio(entry.usage, prompt);
			if (announce && config.notices === "all" && !piSettings().notices) {
				notify(
					ctx,
					formatWarmed({
						subagents: tracker?.cached().count ?? 0,
						cost: cost(entry.usage),
						warms: window.warms,
						total: window.total,
						ratio,
					}),
				);
			}
			if (!warmConfirmed(entry.usage, prompt)) {
				markUnconfirmed(ctx, `a warm read only ${Math.round((ratio ?? 0) * 100)}% of the prompt from cache`);
			}
		}
		refreshStatusLine(ctx);
	};

	const armTimers = (ctx: ExtensionContext) => {
		clearTimers();
		checkTimer = setTimeout(() => checkWarms(lastCtx ?? ctx, true), WARM_CHECK_DELAY_MS);
		checkTimer.unref?.();
		const ability = warmability(ctx);
		const ttlMs = (ability.state === "warmable" ? ability.ttlSeconds : DEFAULT_TTL_SECONDS) * 1000;
		watchdog = setTimeout(() => {
			// No decision came for a whole cache lifetime: pi's run ended.
			const context = lastCtx ?? ctx;
			checkWarms(context, true);
			const now = Date.now();
			const reason: StopReason =
				lastRequestAt !== undefined && config.capMinutes < MAX_CAP_MINUTES && capReached(now, lastRequestAt, config.capMinutes)
					? "cap"
					: lastRequestAt !== undefined && now >= lastRequestAt + PI_IDLE_LIMIT_MS - ttlMs
						? "pi-limit"
						: "pi-stopped";
			stopForcing(context, reason);
			// A run that was forcing and then fell silent without a decision is the
			// dead warmer itself; name it, but only when the model did not change.
			if (reason === "pi-stopped" && window.model === currentKey(context)) {
				notify(context, formatWarmerDead(contextCustomEntries(branchOf(context)), currentKey(context)), "warning");
			}
		}, ttlMs + WATCHDOG_GRACE_MS);
		watchdog.unref?.();
	};

	const startSession = (ctx: ExtensionContext) => {
		clearTimers();
		tracker?.dispose();
		config = applyEnv(loadConfig());
		lastCtx = ctx;
		sessionIds = safeSessionIds(ctx);
		lastRequestAt = undefined;
		lastMissCost = undefined;
		lastDecisionAt = undefined;
		askedWhileIdle = false;
		atRiskCount = undefined;
		silentSinceAt = undefined;
		idleRisk = false;
		warmerHealthy = false;
		window = emptyWindow();
		unconfirmed.clear();
		noticedNoLifetime.clear();
		warnedPiMode = false;
		windowGen += 1;
		tracker = new SubagentTracker({
			events: pi.events,
			sessionIds: () => sessionIds,
			onChange: (kind) => onSubagentChange(kind),
			onJobsChanged: () => scheduleJobsRefresh(),
		});
		setStatus(ctx, undefined);
		const problem = configProblem();
		if (problem) {
			notify(
				ctx,
				`pi-subagents-cache-warm: ${problem}. Using the defaults (mode ${config.mode}), and saving is refused until it is fixed or deleted.`,
				"warning",
			);
		}
		// Probe the RPC once so status can say whether pi-subagents answers.
		void tracker.active();
	};

	/**
	 * Re-read status after `jobs-changed`, coalesced: one read per JOBS_REFRESH_MS.
	 * Only while the status line is up: `jobs-changed` also fires about once a
	 * second per streaming run, and without forcing nothing on screen depends on it.
	 * A read is what catches a run whose finish event was lost.
	 */
	const scheduleJobsRefresh = () => {
		if (!window.forcing || config.mode === "off" || jobsTimer) return;
		jobsTimer = setTimeout(() => {
			jobsTimer = undefined;
			const asked = tracker;
			if (!asked || !window.forcing) return;
			void asked.active().then((active) => {
				if (asked !== tracker) return;
				if (config.mode === "subagents" && window.forcing && active.count === 0) stopForcing(lastCtx, "no-subagents");
				else refreshStatusLine(lastCtx);
			});
		}, JOBS_REFRESH_MS);
		jobsTimer.unref?.();
	};

	const onSubagentChange = (kind: "started" | "complete") => {
		const ctx = lastCtx;
		if (kind === "started" && config.mode !== "off") {
			const ability = warmability(ctx);
			const key = currentKey(ctx);
			if (ability.state === "no-lifetime" && key && !noticedNoLifetime.has(key)) {
				noticedNoLifetime.add(key);
				notify(ctx, formatNoLifetime(key, ability.tier), "warning");
			}
			const piMode = piSettings().mode;
			if (!warnedPiMode && (piMode === "off" || piMode === "streaming")) {
				warnedPiMode = true;
				notify(
					ctx,
					`pi-subagents-cache-warm: pi's cacheWarming is "${piMode}", so the cache is not warmed while waiting for subagents. Set it to "idle".`,
					"warning",
				);
			}
		}
		if (!window.forcing && kind === "started" && lastCtx?.isIdle()) armDeadWarmerWatch(lastCtx);
		if (!window.forcing) return;
		if (config.mode === "subagents" && (tracker?.cached().count ?? 0) === 0) stopForcing(ctx, "no-subagents");
		else refreshStatusLine(ctx);
	};

	pi.on("session_start", (_event, ctx) => startSession(ctx));

	pi.on("session_shutdown", (_event, ctx) => {
		clearTimers();
		setStatus(ctx, undefined);
		tracker?.dispose();
		tracker = undefined;
	});

	pi.on("model_select", (_event, ctx) => {
		lastCtx = ctx;
		clearIdleRisk();
	});

	// The context legitimately changed: pi's warmer restarts from the next request.
	pi.on("session_tree", () => {
		clearIdleRisk();
	});

	pi.on("session_compact", () => {
		clearIdleRisk();
	});

	// The run settled: the next idle wait is what the dead-warmer watch guards.
	// agent_end is a plain event, not a boundary hook, so handling it cannot
	// itself trigger the re-projection that kills pi's warmer.
	pi.on("agent_end", (_event, ctx) => {
		lastCtx = ctx;
		armDeadWarmerWatch(ctx);
	});

	// One turn is one real provider request of the main agent; warms are not
	// turns. pi anchors its idle limit on the request start, so do we.
	pi.on("turn_start", (_event, ctx) => {
		lastCtx = ctx;
		// The new request restarts pi's warmer; the risk state stays until this
		// turn's message_end has checked for a cache miss it would explain.
		clearSilenceTimer();
		// A long response can outlast the last warm's watchdog; the next decision arms it again.
		if (watchdog) clearTimeout(watchdog);
		watchdog = undefined;
		askedWhileIdle = false;
		// Count the last warms now: once this turn's assistant entry exists they
		// are no longer "since the last request".
		// A warm still in flight is aborted by this request, so its missing entry
		// says nothing about the cache.
		window.pendingCheck = false;
		if (window.forced) checkWarms(ctx, false);
		lastRequestAt = Date.now();
	});

	pi.on("message_end", (event, ctx) => {
		const message = (event as { message?: { role?: string; usage?: UsageLike; stopReason?: string } }).message;
		if (message?.role !== "assistant") return;
		lastCtx = ctx;
		// A failed or aborted request says nothing about the cache: keep the counts for the retry.
		if (message.stopReason === "error" || message.stopReason === "aborted" || promptTokens(message.usage) === 0) {
			// The counts stay for the retry, but a decision still waiting on
			// pi-subagents belongs to the request that just failed: it must not
			// turn forcing back on.
			windowGen += 1;
			window.forcing = false;
			clearTimers();
			setStatus(ctx, undefined);
			return;
		}
		if (window.forced) {
			const prompt = promptTokens(message.usage);
			const ratio = readRatio(message.usage, prompt);
			// A miss after a smart-saving stop is expected and already announced.
			const hit = ratio === undefined || ratio >= CONFIRM_RATIO;
			if (config.notices !== "off" && window.warms > 0 && (hit || !window.costly)) {
				notify(
					ctx,
					formatKeptWarm({
						warms: window.warms,
						total: window.total,
						ratio,
						missCost: lastMissCost,
						hit,
					}),
				);
			}
		}
		// A miss this turn, after a wait we believed was doomed: name the cause once,
		// right after pi's own "Cache miss after …" line.
		if (idleRisk && message.usage && missedCache(branchOf(ctx), message.usage)) notify(ctx, formatMissCause());
		clearIdleRisk();
		clearTimers();
		setStatus(ctx, undefined);
		windowGen += 1;
		window = emptyWindow();
	});

	pi.on("cache_warming_decision", async (event, ctx) => {
		lastDecisionAt = Date.now();
		lastCtx = ctx;
		if (ctx.isIdle()) askedWhileIdle = true;
		// A decision at all means pi's warmer is alive. When a fix for pi#10956
		// ships, this is what silences every dead-warmer diagnostic for good.
		if (idleRisk) {
			warmerHealthy = true;
			clearIdleRisk();
		}
		lastMissCost = event.missCost;
		checkWarms(ctx, true, true);
		const asked = tracker;
		const gen = windowGen;
		const active = config.mode === "subagents" && asked ? await asked.active() : (asked?.cached() ?? { count: 0 });
		// The session or the turn changed while pi-subagents answered: this decision
		// belongs to a window that has ended, and forcing now would revive it.
		if (asked !== tracker || gen !== windowGen) return undefined;
		const decision = decide({
			mode: config.mode,
			idle: ctx.isIdle(),
			now: Date.now(),
			lastRequestAt,
			capMinutes: config.capMinutes,
			unconfirmed: warmability(ctx).state === "unconfirmed",
			activeSubagents: active.count,
			smartSaving: config.smartSaving,
			spent: spentSinceRequest(ctx),
			warmCost: event.warmCost,
			missCost: event.missCost,
		});
		if (decision.action === "stop") {
			if (!window.costly || window.forcing) {
				window.costly = true;
				window.forcing = false;
				clearTimers();
				setStatus(ctx, undefined);
				notify(ctx, formatTooCostly(spentSinceRequest(ctx), event.warmCost, event.missCost), "warning");
			}
			return { action: "stop" as const };
		}
		if (decision.action === "pass") {
			if (decision.reason === "cap") stopForcing(ctx, config.capMinutes >= MAX_CAP_MINUTES ? "pi-limit" : "cap");
			else if (decision.reason === "no-subagents") stopForcing(ctx, "no-subagents");
			else if (decision.reason === "off") stopForcing(ctx, "off");
			return undefined;
		}
		window.forced = true;
		window.forcing = true;
		window.pendingCheck = true;
		window.model = currentKey(ctx);
		armTimers(ctx);
		refreshStatusLine(ctx);
		return { action: "warm" as const };
	});

	/** Save a change, apply it to this session, and say what happened. */
	const applyPatch = (patch: Partial<WarmConfig>, ctx: ExtensionContext): PanelResult => {
		try {
			saveConfig(patch);
		} catch (error) {
			return { message: `Could not save ${configPath()}: ${error instanceof Error ? error.message : String(error)}`, warning: true };
		}
		config = applyEnv(loadConfig());
		if (config.mode === "off") stopForcing(ctx, "off");
		else refreshStatusLine(ctx);
		const blocked = envOverrides().filter((key) => key in patch);
		const saved = describePatch(patch);
		if (blocked.length > 0) {
			return { message: `Saved ${saved}, but ${blocked.map(envName).join(" and ")} overrides it in this pi process`, warning: true };
		}
		return { message: `Saved ${saved}` };
	};

	const statusText = async (ctx: ExtensionContext, style: Style): Promise<string> => {
		const active = tracker ? await tracker.active() : { count: 0, source: "unknown" as const };
		const settings = piSettings();
		const ability = warmability(ctx);
		const touch = lastCacheTouch(branchOf(ctx), currentKey(ctx));
		const ttl = ability.state === "warmable" ? ability.ttlSeconds : undefined;
		return formatStatus(
			{
				config,
				overridden: envOverrides(),
				piMode: settings.mode,
				piNotices: settings.notices,
				modelKey: currentKey(ctx),
				warmability: ability,
				active: active.count,
				source: active.source,
				forcing: window.forcing,
				warms: window.warms,
				total: window.total,
				deadline: deadline(),
				file: configPath(),
				fileExists: existsSync(configPath()),
				cacheTier: ability.state === "warmable" ? ability.tier : undefined,
				cacheTtlSeconds: ttl,
				cacheExpiresAt: touch.at !== undefined && ttl !== undefined ? cacheExpiresAt(touch.at, ttl) : undefined,
				cacheOtherModel: touch.otherModel,
				atRisk: atRiskCount,
				atRiskCertain: turnEndHandlerDetected(),
				silentSince: silentSinceAt,
			},
			style,
		);
	};

	pi.registerCommand("subagents-cache-warm", {
		description:
			"Cache warming status; with arguments, change settings ([subagents|on|off] [cap <1-30>] [notices all|summary|off] [smart on|off])",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const parsed = parseArgs(args);
			if (typeof parsed === "string") {
				ctx.ui.notify(parsed, "warning");
				return;
			}
			let saved: PanelResult | undefined;
			if (Object.keys(parsed).length > 0) saved = applyPatch(parsed, ctx);
			const style = themedStyle(ctx);
			const status = await statusText(ctx, style);
			ctx.ui.notify(saved ? `${saved.warning ? style.warn(saved.message) : style.good(saved.message)}\n\n${status}` : status, "info");
		},
	});

	pi.registerCommand("subagents-cache-warm-config", {
		description: "Change pi-subagents-cache-warm settings: mode, time cap, notices, smart saving",
		handler: async (_args, ctx) => {
			lastCtx = ctx;
			const options = {
				rows: () => panelRows(config),
				currentValue: (id: string) => currentValue(config, id),
				apply: (id: string, value: string) => {
					const patch = patchFor(id, value);
					return patch ? applyPatch(patch, ctx) : { message: `Not a valid ${id}: ${value}`, warning: true };
				},
			};
			if (ctx.mode === "tui") {
				await settingsPanel(ctx, `pi-subagents-cache-warm settings (${configPath()})`, options);
				return;
			}
			if (!ctx.hasUI) {
				ctx.ui.notify(`${await statusText(ctx, PLAIN)}\n\n${CONFIG_HELP}`, "info");
				return;
			}
			// RPC hosts: two plain selects, setting then value.
			const rows = options.rows();
			const label = await ctx.ui.select(
				"pi-subagents-cache-warm setting",
				rows.map((row) => `${row.label}: ${options.currentValue(row.id)}`),
			);
			const row = rows.find((candidate) => label?.startsWith(`${candidate.label}:`));
			if (!row) return;
			const value = await ctx.ui.select(`${row.label} — ${row.description}`, row.values);
			if (value === undefined) return;
			const result = options.apply(row.id, value);
			ctx.ui.notify(result.message, result.warning ? "warning" : "info");
		},
	});
}

const CAP_CHOICES = ["30m", "20m", "15m", "10m", "5m"];

function panelRows(config: WarmConfig): PanelRow[] {
	const cap = describeCap(config.capMinutes);
	return [
		{
			id: "mode",
			label: "Mode",
			description: MODES.map((mode) => `${mode}: ${describeMode(mode)}`).join(" · "),
			values: [...MODES],
		},
		{
			id: "cap",
			label: "Time cap",
			description: `How long after the last real request forced warming may continue. ${MAX_CAP_MINUTES}m is the most pi allows. Other values: /subagents-cache-warm cap <1-30>.`,
			values: CAP_CHOICES.includes(cap) ? CAP_CHOICES : [cap, ...CAP_CHOICES],
		},
		{
			id: "smartSaving",
			label: "Smart saving",
			description: `on: ${describeSmartSaving(true)} · off: ${describeSmartSaving(false)}`,
			values: ["on", "off"],
		},
		{
			id: "notices",
			label: "Notices",
			description: NOTICE_LEVELS.map((level) => `${level}: ${describeNotices(level)}`).join(" · "),
			values: [...NOTICE_LEVELS],
		},
	];
}

function currentValue(config: WarmConfig, id: string): string {
	if (id === "mode") return config.mode;
	if (id === "cap") return describeCap(config.capMinutes);
	if (id === "notices") return config.notices;
	if (id === "smartSaving") return config.smartSaving ? "on" : "off";
	return "";
}

function patchFor(id: string, value: string): Partial<WarmConfig> | undefined {
	if (id === "mode") {
		const mode = parseMode(value);
		return mode ? { mode } : undefined;
	}
	if (id === "cap") {
		const cap = parseCap(value);
		return cap === undefined ? undefined : { capMinutes: cap };
	}
	if (id === "smartSaving") {
		const smartSaving = parseSwitch(value);
		return smartSaving === undefined ? undefined : { smartSaving };
	}
	if (id === "notices") {
		const notices = parseNotices(value);
		return notices ? { notices } : undefined;
	}
	return undefined;
}

function describePatch(patch: Partial<WarmConfig>): string {
	const parts: string[] = [];
	if (patch.mode) parts.push(`mode ${patch.mode}`);
	if (patch.capMinutes !== undefined) parts.push(`cap ${describeCap(patch.capMinutes)} (${describeCapLimit(patch.capMinutes)})`);
	if (patch.notices) parts.push(`notices ${patch.notices}`);
	if (patch.smartSaving !== undefined) parts.push(`smart saving ${patch.smartSaving ? "on" : "off"}`);
	return parts.join(", ");
}

function envName(key: keyof WarmConfig): string {
	return {
		mode: "PI_CACHE_WARM_MODE",
		capMinutes: "PI_CACHE_WARM_CAP_MIN",
		notices: "PI_CACHE_WARM_NOTICES",
		smartSaving: "PI_CACHE_WARM_SMART_SAVING",
	}[key];
}

/** Theme colours in the terminal UI, where pi would otherwise dim the whole notice; plain text elsewhere. */
function themedStyle(ctx: ExtensionContext): Style {
	if (ctx.mode !== "tui") return PLAIN;
	try {
		const theme = ctx.ui.theme;
		if (typeof theme?.fg !== "function") return PLAIN;
		return {
			label: (text) => theme.fg("accent", text),
			value: (text) => theme.bold(theme.fg("text", text)),
			note: (text) => theme.fg("muted", text),
			good: (text) => theme.fg("success", text),
			warn: (text) => theme.fg("warning", text),
		};
	} catch {
		return PLAIN;
	}
}

/** `/subagents-cache-warm` arguments → a settings patch (empty for plain status), or a warning. */
export function parseArgs(args: string): Partial<WarmConfig> | string {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const patch: Partial<WarmConfig> = {};
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index].toLowerCase();
		if (token === "status") continue;
		const mode = parseMode(token);
		if (mode) {
			patch.mode = mode;
			continue;
		}
		if (token === "cap") {
			const value = tokens[++index];
			const cap = parseCap(value ?? "");
			if (cap === undefined)
				return `cap takes 1 to ${MAX_CAP_MINUTES} minutes, or max (pi stops idle warming after ${MAX_CAP_MINUTES}m), not "${value ?? ""}".\n\n${CONFIG_HELP}`;
			patch.capMinutes = cap;
			continue;
		}
		if (token === "notices") {
			const value = parseNotices(tokens[++index]);
			if (value === undefined) return `notices takes all, summary or off.\n\n${CONFIG_HELP}`;
			patch.notices = value;
			continue;
		}
		if (token === "smart") {
			const value = parseSwitch(tokens[++index]);
			if (value === undefined) return `smart takes on or off.\n\n${CONFIG_HELP}`;
			patch.smartSaving = value;
			continue;
		}
		return `Unknown argument "${tokens[index]}".\n\n${CONFIG_HELP}`;
	}
	return patch;
}

function modelKey(model: { provider?: string; id?: string }): string {
	return `${model.provider}/${model.id}`;
}

function entryKey(entry: EntryLike): string {
	return entry.id ?? JSON.stringify(entry.usage ?? {});
}

/** The names pi-subagents may use for this session: its file (when saved) and its id. */
function safeSessionIds(ctx: ExtensionContext): (string | undefined)[] {
	try {
		return [ctx.sessionManager.getSessionFile?.(), ctx.sessionManager.getSessionId()];
	} catch {
		return [];
	}
}
