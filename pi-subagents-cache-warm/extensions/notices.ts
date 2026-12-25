// Text for notices, the status line and `/subagents-cache-warm status`.
//
// Shown with ctx.ui.notify / ctx.ui.setStatus only. pi.sendMessage would add a
// custom message to the LLM context, change the cached prefix and break the
// very cache this extension keeps warm.

import { describeCap, MAX_CAP_MINUTES, type WarmConfig } from "./config.ts";
import { forcedWarmsAllowed, piWarmsAtLifetime, WARM_DELAY_MS, type ContextCustomEntry } from "./policy.ts";
import type { ActiveSource } from "./subagents.ts";

/** Dollars with at least three decimals, more when the amount is tiny (pi's style). */
export function dollars(value: number): string {
	const fixed = Math.max(0, value)
		.toFixed(6)
		.replace(/(\.\d{3}\d*?)0+$/, "$1");
	return `$${fixed}`;
}

export function percent(ratio: number): string {
	return `${Math.round(Math.max(0, ratio) * 100)}%`;
}

export function clock(ms: number): string {
	const date = new Date(ms);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function subagentsText(count: number): string {
	return count === 1 ? "1 subagent" : `${count} subagents`;
}

function warmsText(count: number): string {
	return count === 1 ? "1 warm" : `${count} warms`;
}

/** Why the warm happened: the running subagents, or plain idle time in `on` mode. */
function why(subagents: number): string {
	return subagents > 0 ? `for ${subagentsText(subagents)}` : "while idle";
}

export interface WarmNotice {
	subagents: number;
	cost: number;
	warms: number;
	total: number;
	/** Share of the prompt the warm read from cache. */
	ratio?: number;
}

export function formatWarmed(notice: WarmNotice): string {
	const read = notice.ratio === undefined ? "" : `, read ${percent(notice.ratio)}`;
	return `Cache warmed ${why(notice.subagents)}: ${dollars(notice.cost)}${read} (${warmsText(notice.warms)}, ${dollars(notice.total)} so far)`;
}

export interface KeptWarmNotice {
	warms: number;
	total: number;
	/** Share of the prompt the real turn read from cache. */
	ratio: number | undefined;
	/** pi's estimate of what a miss would have cost, from the last decision event. */
	missCost: number | undefined;
	hit: boolean;
}

export function formatKeptWarm(notice: KeptWarmNotice): string {
	const spend = `${warmsText(notice.warms)} ${dollars(notice.total)}`;
	const read = notice.ratio === undefined ? "" : `, read ${percent(notice.ratio)} from cache`;
	if (!notice.hit) return `Cache kept warm but the next turn missed: ${spend}${read}`;
	const avoided = notice.missCost === undefined ? "" : `, avoided ≈ ${dollars(notice.missCost)} miss`;
	return `Cache kept warm: ${spend}${read}${avoided}`;
}

/** Smart saving ended warming. Shown whatever the notices level. */
export function formatTooCostly(spent: number, warmCost: number, missCost: number): string {
	return `pi-subagents-cache-warm: stopped warming to save money: spent ${dollars(spent)}, one more ${dollars(warmCost)} warm would reach the ${dollars(missCost)} a cache miss costs. No more warms until the next turn.`;
}

export type StopReason = "no-subagents" | "cap" | "pi-limit" | "pi-stopped" | "unconfirmed" | "off";

export function formatStopped(reason: StopReason, total: number, config: WarmConfig, model?: string): string {
	const why = {
		"no-subagents": "no subagents running",
		cap: `cap ${describeCap(config.capMinutes)}`,
		"pi-limit": "pi 30m idle limit",
		"pi-stopped": "pi stopped warming",
		unconfirmed: `cache not confirmed on ${model ?? "this model"}`,
		off: "turned off",
	}[reason];
	return `Cache warming stopped: ${why}, spent ${dollars(total)}`;
}

/** The context entries that kill pi's warmer, as a list for a notice. */
function customList(entries: readonly ContextCustomEntry[]): string {
	const names = entries.map((entry) =>
		entry.type === "custom_message"
			? (entry.customType ?? "a custom message")
			: entry.type === "compaction"
				? "a compaction"
				: "a branch summary",
	);
	return [...new Set(names)].join(", ");
}

const DEAD_WARMER_FIXES = [
	"Fixes:",
	"  - PI_CACHE_RETENTION=long (1h cache: waits under an hour stop missing; each write costs 2x input)",
	"  - upgrade pi once earendil-works/pi#10956 ships a release",
].join("\n");

/** Watchdog confirmation: pi's warmer stayed silent through the time its first refresh was due. */
export function formatWarmerDead(entries: readonly ContextCustomEntry[], modelKey: string | undefined): string {
	const silent = `pi-subagents-cache-warm: pi's cache warmer went silent on ${modelKey ?? "this model"}`;
	// Without custom entries pi#10956 cannot be the cause, so neither it nor its fixes are named.
	if (entries.length === 0) return `${silent}: no further warming decision arrived.`;
	return [
		`${silent}: no warming decision since the last turn.`,
		`The context holds ${customList(entries)} — likely pi#10956: any turn_end handler plus a custom message in context stops pi's warmer.`,
		DEAD_WARMER_FIXES,
	].join("\n");
}

/** The one-line cause that follows pi's own cache-miss notice. */
export function formatMissCause(): string {
	return "Cache miss cause: pi's warmer stopped silently (pi#10956); see /subagents-cache-warm";
}

export interface StatusLine {
	subagents: number;
	warms: number;
	total: number;
	deadline: { at: number; by: "cap" | "pi" };
}

export function formatStatusLine(line: StatusLine): string {
	const limit = line.deadline.by === "pi" ? "pi 30m limit" : "cap";
	const parts = ["cache warm"];
	if (line.subagents > 0) parts.push(subagentsText(line.subagents));
	parts.push(`${warmsText(line.warms)} ${dollars(line.total)}`);
	parts.push(`stops ${clock(line.deadline.at)} (${limit})`);
	return parts.join(" · ");
}

export type Warmability =
	| { state: "warmable"; ttlSeconds: number; tier: "short" | "long" }
	| { state: "unconfirmed" }
	| { state: "no-lifetime"; tier: "short" | "long" }
	| { state: "not-replayable" }
	| { state: "no-model" };

/** The fix for a model pi cannot warm, printed in status and in a one-time notice. */
export function formatNoLifetime(modelKey: string, tier: "short" | "long"): string {
	const seconds = tier === "long" ? 3600 : 300;
	// pi reads model overrides from models.json, per provider and model id.
	// Provider ids have no "/", model ids may (gateways: "anthropic/claude-...").
	const slash = modelKey.indexOf("/");
	const provider = slash < 0 ? modelKey : modelKey.slice(0, slash);
	const id = slash < 0 ? modelKey : modelKey.slice(slash + 1);
	return [
		`${modelKey} is not warmable by pi: it has no promptCache.${tier} lifetime.`,
		tier === "long" ? "Fix:" : "Fix, either:",
		"  - in ~/.pi/agent/models.json (merge with what is there):",
		`    { "providers": { "${provider}": { "modelOverrides": { "${id}": { "promptCache": { "${tier}": ${seconds} } } } } } }`,
		"    (use the provider's documented lifetime, conservative end)",
		// already set when the missing lifetime is the long one
		...(tier === "long"
			? []
			: [
					"  - PI_CACHE_RETENTION=long (OpenAI: 24h retention, no warming needed;",
					"    Anthropic: 1h cache, but every cache write costs 2x input instead of 1.25x)",
				]),
	].join("\n");
}

export interface StatusReport {
	config: WarmConfig;
	/** Settings an environment variable overrides. */
	overridden?: readonly (keyof WarmConfig)[];
	piMode: string | undefined;
	piNotices: boolean;
	modelKey: string | undefined;
	warmability: Warmability;
	active: number;
	source: ActiveSource;
	forcing: boolean;
	warms: number;
	total: number;
	deadline: { at: number; by: "cap" | "pi" } | undefined;
	file: string;
	/** Whether the settings file exists; the row is hidden when it does not. */
	fileExists: boolean;
	/** The active cache tier and lifetime, when the model is warmable. */
	cacheTier: "short" | "long" | undefined;
	cacheTtlSeconds: number | undefined;
	/** When the cache entry expires, from the last touch on the branch. */
	cacheExpiresAt: number | undefined;
	/** The last successful request used another model, so the cache is cold. */
	cacheOtherModel: boolean;
	/** Context entries whose re-projection kills pi's warmer, when pi would warm at this lifetime. */
	atRisk: number | undefined;
	/** Whether a turn_end-handling extension was detected; without it the risk is only likely. */
	atRiskCertain: boolean;
	/** When the silence watchdog concluded pi's warmer stopped. */
	silentSince: number | undefined;
}

/** Colours for `/subagents-cache-warm`; pi shows info notices dimmed unless the text brings its own. */
export interface Style {
	label(text: string): string;
	value(text: string): string;
	note(text: string): string;
	good(text: string): string;
	warn(text: string): string;
}

const same = (text: string) => text;
export const PLAIN: Style = { label: same, value: same, note: same, good: same, warn: same };

const MODE_NOTES: Record<WarmConfig["mode"], string> = {
	subagents: "warm while one of this session's subagents runs",
	on: "warm whenever the agent is idle",
	off: "pi decides alone",
};

const NOTICE_NOTES: Record<WarmConfig["notices"], string> = {
	all: "a line per warm, the summary, early stops",
	summary: "the summary at the wake-up turn and early stops",
	off: "warnings only",
};

export function describeMode(mode: WarmConfig["mode"]): string {
	return MODE_NOTES[mode];
}

export function describeNotices(level: WarmConfig["notices"]): string {
	return NOTICE_NOTES[level];
}

export function describeSmartSaving(on: boolean): string {
	return on ? "stop before warms cost as much as a miss" : "warm whatever it costs";
}

export function describeCapLimit(cap: number): string {
	return cap >= MAX_CAP_MINUTES
		? `the most pi allows: it stops idle warming ${MAX_CAP_MINUTES}m after the last request`
		: `pi allows up to ${MAX_CAP_MINUTES}m`;
}

export function formatStatus(report: StatusReport, style: Style = PLAIN): string {
	const { config } = report;
	const env = (key: keyof WarmConfig, name: string) => (report.overridden?.includes(key) ? style.warn(` (set by ${name})`) : "");
	const row = statusRow(style);
	const lines = [
		row("mode", style.value(config.mode) + env("mode", "PI_CACHE_WARM_MODE"), `— ${describeMode(config.mode)}`),
		row(
			"cap",
			style.value(describeCap(config.capMinutes)) + env("capMinutes", "PI_CACHE_WARM_CAP_MIN"),
			`— ${describeCapLimit(config.capMinutes)}${capWarmsNote(report, style)}`,
		),
		row(
			"notices",
			style.value(config.notices) + env("notices", "PI_CACHE_WARM_NOTICES"),
			`— ${describeNotices(config.notices)}${report.piNotices && config.notices === "all" ? "; per-warm lines come from pi (its notices.cacheWarming is on)" : ""}`,
		),
		row(
			"smart saving",
			style.value(config.smartSaving ? "on" : "off") + env("smartSaving", "PI_CACHE_WARM_SMART_SAVING"),
			`— ${describeSmartSaving(config.smartSaving)}`,
		),
		row("pi warming", piModeValue(report.piMode, style), piWarmingNote(report)),
		row("model", style.value(report.modelKey ?? "none"), ""),
		row("", warmabilityValue(report.warmability, style)),
	];
	const cache = cacheRow(report, style);
	if (cache) lines.push(cache);
	lines.push(row("subagents", style.value(`${report.active} active`), `— ${describeSource(report.source)}`));
	if (report.forcing && report.deadline) {
		lines.push(
			row(
				"warming now",
				style.good(`${warmsText(report.warms)}, ${dollars(report.total)}`),
				`since the last turn; stops ${clock(report.deadline.at)} (${report.deadline.by === "pi" ? "pi's 30m limit" : "cap"})`,
			),
		);
	}
	if (report.fileExists) lines.push(row("file", style.note(report.file)));
	lines.push(
		"",
		style.note(
			"Change with /subagents-cache-warm-config, or /subagents-cache-warm <mode> | cap <1-30> | notices <all|summary|off> | smart <on|off>",
		),
	);
	if (report.warmability.state === "no-lifetime" && report.modelKey) {
		lines.push("", style.warn(formatNoLifetime(report.modelKey, report.warmability.tier)));
	}
	return lines.join("\n");
}

/** One `label    value — note` line of the status text. */
function statusRow(style: Style): (label: string, value: string, note?: string) => string {
	return (label, value, note = "") => `${style.label(label.padEnd(14))}${value}${note ? ` ${style.note(note)}` : ""}`;
}

/** The `cap` row's extra note: how many forced warms the lifetime allows, or a warning when none fit. */
function capWarmsNote(report: StatusReport, style: Style): string {
	if (report.cacheTtlSeconds === undefined || !piWarmsAtLifetime(report.cacheTtlSeconds)) return "";
	const allowed = forcedWarmsAllowed(report.config.capMinutes, report.cacheTtlSeconds);
	if (allowed === 0)
		return ` ${style.warn(`— allows no forced warm: the cap ends before pi's first refresh at ${describeDelay(report.cacheTtlSeconds)}`)}`;
	return ` — allows ${allowed === 1 ? "1 forced warm" : `${allowed} forced warms`} at this cache lifetime`;
}

function describeDelay(ttlSeconds: number): string {
	const delay = WARM_DELAY_MS(ttlSeconds);
	if (delay === undefined) return "—";
	const minutes = Math.floor(delay / 60_000);
	const seconds = Math.round((delay % 60_000) / 1000);
	return minutes > 0 ? `${minutes}m${seconds ? ` ${seconds}s` : ""}` : `${seconds}s`;
}

function duration(ms: number): string {
	const totalSeconds = Math.round(Math.abs(ms) / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes === 0) return `${seconds}s`;
	if (seconds === 0) return `${minutes}m`;
	return `${minutes}m ${seconds}s`;
}

/** The `cache` row, when the model is warmable and a request has been made. */
function cacheRow(report: StatusReport, style: Style): string | undefined {
	const row = statusRow(style);
	if (report.cacheTtlSeconds === undefined || report.cacheTier === undefined) return undefined;
	if (report.cacheExpiresAt === undefined) {
		if (!report.cacheOtherModel) return undefined;
		return row("cache", style.value(`${report.cacheTier} ${report.cacheTtlSeconds}s`), "— cold: model changed");
	}
	const left = report.cacheExpiresAt - Date.now();
	const note = left >= 0 ? `— expires ${clock(report.cacheExpiresAt)} (in ${duration(left)})` : `— expired ${duration(left)} ago`;
	return row("cache", style.value(`${report.cacheTier} ${report.cacheTtlSeconds}s`), note);
}

/** The `pi warming` row's note, beyond pi's own mode. */
function piWarmingNote(report: StatusReport): string {
	const modeNote = piModeNote(report.piMode);
	const base = modeNote === "" ? "" : `${modeNote}`;
	if (base !== "") return base;
	if (report.cacheTtlSeconds !== undefined && !piWarmsAtLifetime(report.cacheTtlSeconds)) {
		return `— not needed — cache lifetime ${Math.round(report.cacheTtlSeconds / 60)}m outlasts pi's 30m idle limit`;
	}
	if (report.silentSince !== undefined) return `— silent since ${clock(report.silentSince)} (pi's warmer stopped; see the notice)`;
	if (report.atRisk !== undefined && report.atRisk > 0) {
		const likely = report.atRiskCertain ? "" : "likely ";
		return `— ${likely}at risk: ${report.atRisk} custom message${report.atRisk === 1 ? "" : "s"} in context (pi#10956)`;
	}
	return "";
}

function piModeValue(mode: string | undefined, style: Style): string {
	const shown = mode ?? "idle";
	return shown === "idle" ? style.good(shown) : style.warn(shown);
}

function piModeNote(mode: string | undefined): string {
	if (mode === "off") return '— pi\'s cacheWarming is off: nothing is warmed. Set it to "idle".';
	if (mode === "streaming") return '— pi\'s cacheWarming is streaming: idle waits are never warmed. Set it to "idle".';
	return "";
}

function warmabilityValue(warmability: Warmability, style: Style): string {
	switch (warmability.state) {
		case "warmable":
			return `${style.good("warmable")} ${style.note(`— cache lifetime ${warmability.ttlSeconds}s`)}`;
		case "unconfirmed":
			return `${style.warn("unconfirmed")} ${style.note("— a forced warm did not read from cache, so forcing is off for this session")}`;
		case "no-lifetime":
			return `${style.warn("not warmable by pi")} ${style.note(`— no promptCache.${warmability.tier}, see below`)}`;
		case "not-replayable":
			return `${style.warn("not warmable by pi")} ${style.note("— thinking without adaptive mode: pi cannot replay the request safely")}`;
		case "no-model":
			return style.note("no model selected");
	}
}

function describeSource(source: ActiveSource): string {
	if (source === "rpc") return "from pi-subagents status";
	if (source === "events") return "from pi-subagents events; status RPC did not answer";
	return "pi-subagents not detected";
}
