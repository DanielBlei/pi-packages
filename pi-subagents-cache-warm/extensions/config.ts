// Settings for pi-subagents-cache-warm.
//
// Stored in `<agent dir>/pi-subagents-cache-warm.json` (next to pi-keeper's and
// pi-session-topic's), re-read on `session_start`, written by `/subagents-cache-warm`
// and `/subagents-cache-warm-config`. Environment variables are one-off overrides and
// win over the file.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { PI_IDLE_LIMIT_MINUTES } from "./policy.ts";

/**
 * - `off`: never change pi's warming decision.
 * - `subagents`: force a warm while an async subagent of this session runs.
 * - `on`: force a warm during any idle period.
 */
export type WarmMode = "off" | "subagents" | "on";

/**
 * - `all`: a line after each forced warm, the summary at the wake-up turn, and a line when warming stops early.
 * - `summary`: only the summary and the early-stop line.
 * - `off`: none of these. Warnings that need action (an unconfirmed cache, a
 *   model pi cannot warm, pi's warming switched off) are always shown.
 */
export type NoticeLevel = "all" | "summary" | "off";

export interface WarmConfig {
	mode: WarmMode;
	/** Minutes after the start of the last real request, at most PI_IDLE_LIMIT_MINUTES. */
	capMinutes: number;
	notices: NoticeLevel;
	/** Stop warming once it would cost more than the cache miss it avoids. */
	smartSaving: boolean;
}

export const CONFIG_FILE = "pi-subagents-cache-warm.json";
export const MODES: readonly WarmMode[] = ["subagents", "on", "off"];
export const NOTICE_LEVELS: readonly NoticeLevel[] = ["all", "summary", "off"];
/** pi stops idle warming this long after the last real request; extensions cannot extend it. */
export const MAX_CAP_MINUTES = PI_IDLE_LIMIT_MINUTES;

export const DEFAULT_CONFIG: WarmConfig = {
	mode: "subagents",
	capMinutes: MAX_CAP_MINUTES,
	notices: "all",
	smartSaving: true,
};

export function configPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, CONFIG_FILE);
}

/** The file's settings object, or why it cannot be used. A missing file is neither. */
function readStored(path: string): { value?: unknown; problem?: string } {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		return code === "ENOENT" ? {} : { problem: `${path} cannot be read (${code})` };
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { problem: `${path} is not valid JSON` };
	}
	return value && typeof value === "object" && !Array.isArray(value) ? { value } : { problem: `${path} is not a JSON object` };
}

/** Why the settings file is unusable, if it is: the defaults apply and it must not be saved over. */
export function configProblem(agentDir: string = getAgentDir()): string | undefined {
	return readStored(configPath(agentDir)).problem;
}

/** Read the file, keeping only valid fields; a missing or broken file is the default. */
export function loadConfig(agentDir: string = getAgentDir()): WarmConfig {
	return coerceConfig(readStored(configPath(agentDir)).value);
}

/** Field-by-field validation: one bad value must not discard the rest. */
export function coerceConfig(raw: unknown): WarmConfig {
	const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	return {
		mode: parseMode(source.mode) ?? DEFAULT_CONFIG.mode,
		capMinutes: storedCap(source.capMinutes) ?? DEFAULT_CONFIG.capMinutes,
		notices: parseNotices(source.notices) ?? DEFAULT_CONFIG.notices,
		smartSaving: parseSwitch(source.smartSaving) ?? DEFAULT_CONFIG.smartSaving,
	};
}

export function parseMode(value: unknown): WarmMode | undefined {
	const text = typeof value === "string" ? value.trim().toLowerCase() : "";
	return (MODES as readonly string[]).includes(text) ? (text as WarmMode) : undefined;
}

/** `on` or `off` (also true/false, 1/0). */
export function parseSwitch(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	return typeof value === "string" ? flag(value) : undefined;
}

/** `all`, `summary` or `off`; also `on`/`true` (all) and `false` (off), as 0.1 files stored a boolean. */
export function parseNotices(value: unknown): NoticeLevel | undefined {
	if (typeof value === "boolean") return value ? "all" : "off";
	const text = typeof value === "string" ? value.trim().toLowerCase() : "";
	if ((NOTICE_LEVELS as readonly string[]).includes(text)) return text as NoticeLevel;
	const on = flag(text);
	return on === undefined ? undefined : on ? "all" : "off";
}

/**
 * A cap typed by the user: whole minutes from 1 to 30, optionally with an `m`,
 * or `max` for 30. Undefined when invalid.
 */
export function parseCap(value: unknown): number | undefined {
	if (typeof value === "string") {
		const text = value.trim().toLowerCase();
		if (text === "max") return MAX_CAP_MINUTES;
		const match = /^(\d+)m?$/.exec(text);
		return match ? parseCap(Number.parseInt(match[1], 10)) : undefined;
	}
	if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
	return value >= 1 && value <= MAX_CAP_MINUTES ? value : undefined;
}

/**
 * A cap from the file or the environment. Older versions allowed more than 30
 * and `none`/`0`/null for no cap; pi's limit makes all of them the maximum.
 */
function storedCap(value: unknown): number | undefined {
	if (typeof value === "string" && /^\d+$/.test(value.trim())) return storedCap(Number(value.trim()));
	if (value === null || value === 0 || value === "none") return MAX_CAP_MINUTES;
	if (typeof value === "number" && Number.isInteger(value) && value > MAX_CAP_MINUTES) return MAX_CAP_MINUTES;
	return parseCap(value);
}

function envCap(value: string | undefined): number | undefined {
	return value?.trim() ? storedCap(value.trim().toLowerCase()) : undefined;
}

/** Merge a patch into the stored config and write it back atomically. Throws rather than replace a broken file. */
export function saveConfig(patch: Partial<WarmConfig>, agentDir: string = getAgentDir()): WarmConfig {
	const problem = configProblem(agentDir);
	if (problem) throw new Error(`${problem}; fix or delete it first`);
	const next = coerceConfig({ ...loadConfig(agentDir), ...patch });
	const path = configPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
	renameSync(temp, path);
	return next;
}

export interface ConfigEnvironment {
	PI_CACHE_WARM_MODE?: string;
	PI_CACHE_WARM_CAP_MIN?: string;
	PI_CACHE_WARM_NOTICES?: string;
	PI_CACHE_WARM_SMART_SAVING?: string;
}

/** Environment overrides on top of the file. Empty or invalid values are ignored. */
export function applyEnv(config: WarmConfig, env: ConfigEnvironment = process.env): WarmConfig {
	const resolved = { ...config };
	const mode = parseMode(env.PI_CACHE_WARM_MODE);
	if (mode) resolved.mode = mode;
	const cap = envCap(env.PI_CACHE_WARM_CAP_MIN);
	if (cap !== undefined) resolved.capMinutes = cap;
	const notices = parseNotices(env.PI_CACHE_WARM_NOTICES);
	if (notices !== undefined) resolved.notices = notices;
	const smartSaving = parseSwitch(env.PI_CACHE_WARM_SMART_SAVING);
	if (smartSaving !== undefined) resolved.smartSaving = smartSaving;
	return resolved;
}

/** Settings that an environment variable currently overrides, so saving them has no effect yet. */
export function envOverrides(env: ConfigEnvironment = process.env): (keyof WarmConfig)[] {
	const keys: (keyof WarmConfig)[] = [];
	if (parseMode(env.PI_CACHE_WARM_MODE)) keys.push("mode");
	if (envCap(env.PI_CACHE_WARM_CAP_MIN) !== undefined) keys.push("capMinutes");
	if (parseNotices(env.PI_CACHE_WARM_NOTICES)) keys.push("notices");
	if (parseSwitch(env.PI_CACHE_WARM_SMART_SAVING) !== undefined) keys.push("smartSaving");
	return keys;
}

export function flag(value: string | undefined): boolean | undefined {
	const text = value?.trim().toLowerCase();
	if (!text) return undefined;
	if (text === "1" || text === "true" || text === "on") return true;
	if (text === "0" || text === "false" || text === "off") return false;
	return undefined;
}

export function describeCap(cap: number): string {
	return `${cap}m`;
}

export const CONFIG_HELP = [
	"Usage: /subagents-cache-warm [subagents|on|off] [cap <1-30>|cap max] [notices all|summary|off] [smart on|off]",
	"       /subagents-cache-warm-config opens the settings panel.",
].join("\n");
