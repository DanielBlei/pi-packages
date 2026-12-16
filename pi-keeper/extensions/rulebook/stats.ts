/**
 * Rule statistics (docs/adr/0010-rulebook.md, RB-22, RB-23): what each rule did,
 * kept in `<agent dir>/pi-keeper/rule-stats.json` next to `rule-fires.json`:
 *
 *   { "version": 1, "user": { "<rule>": RuleStats }, "projects": { "<sha256(root)>": { "<rule>": RuleStats } } }
 *
 * A user rule is kept across all projects, a project rule per project, as the
 * fire counts are. The file is read again before every update (another session
 * may have written it) and written atomically, 0600 in a 0700 folder. A missing
 * or damaged file reads as empty; a failed write is ignored: a fire never fails
 * because of its statistics.
 *
 * Free of pi types, like rulebook.ts.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { findProjectRoot, sha256 } from "../project-rules/files.ts";

export const RECENT_FIRES = 10;

export const FIRE_CAUSES = ["regex", "judge", "no verdict"] as const;
export const OUTCOMES = ["acted", "no action", "replied", "no chance", "aborted"] as const;
export const JUDGE_ANSWERS = ["yes", "no", "timeout", "error", "unclear", "no model", "aborted"] as const;

export interface RecentFire {
	/** Matches the fire's outcome to it when the run settles. */
	readonly id: string;
	readonly at: string;
	readonly sentence: string;
	readonly by: string;
	readonly model?: string;
	readonly judge?: string;
	readonly outcome?: string;
}

export interface RuleStats {
	/** When this rule's statistics started. */
	since: string;
	fires: number;
	by: Record<string, number>;
	outcomes: Record<string, number>;
	judge: Record<string, number>;
	judgeMs: number;
	judgeMaxMs: number;
	models: Record<string, number>;
	recent: RecentFire[];
}

interface Store {
	version: 1;
	user: Record<string, RuleStats>;
	projects: Record<string, Record<string, RuleStats>>;
}

export type StatsUpdate =
	| { readonly type: "fire"; readonly fire: RecentFire }
	| { readonly type: "judged"; readonly answer: string; readonly ms: number }
	| { readonly type: "outcome"; readonly id: string; readonly outcome: string };

export const ruleStatsFile = (agentDir: string): string => join(agentDir, "pi-keeper", "rule-stats.json");

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

function counts(value: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (isObject(value)) for (const [key, n] of Object.entries(value)) if (count(n) > 0) out[key] = count(n);
	return out;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function recent(value: unknown): RecentFire[] {
	if (!Array.isArray(value)) return [];
	const out: RecentFire[] = [];
	for (const item of value.slice(0, RECENT_FIRES)) {
		if (!isObject(item)) continue;
		const [id, at, sentence, by] = [text(item.id), text(item.at), text(item.sentence), text(item.by)];
		if (id === undefined || at === undefined || sentence === undefined || by === undefined) continue;
		const [model, judge, outcome] = [text(item.model), text(item.judge), text(item.outcome)];
		out.push({
			id,
			at,
			sentence,
			by,
			...(model === undefined ? {} : { model }),
			...(judge === undefined ? {} : { judge }),
			...(outcome === undefined ? {} : { outcome }),
		});
	}
	return out;
}

export const emptyStats = (since: string): RuleStats => ({
	since,
	fires: 0,
	by: {},
	outcomes: {},
	judge: {},
	judgeMs: 0,
	judgeMaxMs: 0,
	models: {},
	recent: [],
});

function stats(value: unknown): RuleStats | undefined {
	if (!isObject(value) || text(value.since) === undefined) return undefined;
	return {
		since: text(value.since) as string,
		fires: count(value.fires),
		by: counts(value.by),
		outcomes: counts(value.outcomes),
		judge: counts(value.judge),
		judgeMs: count(value.judgeMs),
		judgeMaxMs: count(value.judgeMaxMs),
		models: counts(value.models),
		recent: recent(value.recent),
	};
}

function rules(value: unknown): Record<string, RuleStats> {
	const out: Record<string, RuleStats> = {};
	if (isObject(value))
		for (const [name, entry] of Object.entries(value)) {
			const parsed = stats(entry);
			if (parsed !== undefined) setOwn(out, name, parsed);
		}
	return out;
}

function readStore(agentDir: string): Store {
	try {
		const parsed: unknown = JSON.parse(readFileSync(ruleStatsFile(agentDir), "utf8"));
		if (!isObject(parsed)) return { version: 1, user: {}, projects: {} };
		const projects: Record<string, Record<string, RuleStats>> = {};
		if (isObject(parsed.projects)) for (const [key, value] of Object.entries(parsed.projects)) projects[key] = rules(value);
		return { version: 1, user: rules(parsed.user), projects };
	} catch {
		return { version: 1, user: {}, projects: {} };
	}
}

/** One rule's statistics, or undefined when it has none yet. Never throws. */
export function readRuleStats(agentDir: string, cwd: string, kind: "user" | "project", name: string): RuleStats | undefined {
	try {
		const store = readStore(agentDir);
		const scope = kind === "user" ? store.user : store.projects[sha256(findProjectRoot(cwd))];
		return scope !== undefined && Object.hasOwn(scope, name) ? scope[name] : undefined;
	} catch {
		return undefined;
	}
}

const bump = (map: Record<string, number>, key: string, by = 1): void => {
	map[key] = (Object.hasOwn(map, key) ? map[key] : 0) + by;
};

/**
 * `name` as the dictionary's own property: a rule can be called `__proto__.md`,
 * and assigning that name to a plain object changes its prototype instead of
 * adding an entry, so the statistics would never save. `JSON.stringify` and
 * `Object.entries` read these as they read any own property.
 */
const setOwn = (target: Record<string, RuleStats>, name: string, value: RuleStats): void => {
	Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true });
};

/** Apply one update to a rule's statistics. Pure; exported for the tests and the report. */
export function applyUpdate(stats: RuleStats, update: StatsUpdate): RuleStats {
	if (update.type === "fire") {
		const next = { ...stats, fires: stats.fires + 1, by: { ...stats.by }, models: { ...stats.models } };
		bump(next.by, update.fire.by);
		if (update.fire.model !== undefined) bump(next.models, update.fire.model);
		next.recent = [update.fire, ...stats.recent].slice(0, RECENT_FIRES);
		return next;
	}
	if (update.type === "judged") {
		const next = { ...stats, judge: { ...stats.judge } };
		bump(next.judge, update.answer);
		next.judgeMs = stats.judgeMs + Math.max(0, Math.round(update.ms));
		next.judgeMaxMs = Math.max(stats.judgeMaxMs, Math.round(update.ms));
		return next;
	}
	const next = { ...stats, outcomes: { ...stats.outcomes } };
	bump(next.outcomes, update.outcome);
	next.recent = stats.recent.map((fire) => (fire.id === update.id ? { ...fire, outcome: update.outcome } : fire));
	return next;
}

/** Apply updates for rules of this session, in one read and one write. Never throws; false when nothing was saved. */
export function updateRuleStats(
	agentDir: string,
	cwd: string,
	updates: readonly { readonly kind: "user" | "project"; readonly name: string; readonly update: StatsUpdate }[],
	now = new Date().toISOString(),
): boolean {
	if (updates.length === 0) return true;
	const file = ruleStatsFile(agentDir);
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		const store = readStore(agentDir);
		let projectKey: string | undefined;
		for (const { kind, name, update } of updates) {
			let scope = store.user;
			if (kind === "project") {
				projectKey ??= sha256(findProjectRoot(cwd));
				scope = store.projects[projectKey] ?? (store.projects[projectKey] = {});
			}
			const current = Object.hasOwn(scope, name) ? scope[name] : emptyStats(now);
			setOwn(scope, name, applyUpdate(current, update));
		}
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		try {
			chmodSync(dirname(file), 0o700);
		} catch {
			/* not ours to change */
		}
		writeFileSync(temp, `${JSON.stringify(store, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temp, file);
		return true;
	} catch {
		try {
			unlinkSync(temp);
		} catch {
			/* nothing to clean */
		}
		return false;
	}
}

const pct = (part: number, whole: number): string => (whole === 0 ? "" : ` (${Math.round((part / whole) * 100)}%)`);
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const listed = (map: Record<string, number>, order: readonly string[]): string =>
	[...order.filter((key) => (map[key] ?? 0) > 0), ...Object.keys(map).filter((key) => !order.includes(key))]
		.map((key) => `${key} ${map[key]}`)
		.join(" · ");

/** The Stats tab and the report's text: plain lines, no colours (RB-23). */
export function statsLines(stats: RuleStats | undefined, options: { readonly unlessRan: boolean }): string[] {
	if (stats === undefined || (stats.fires === 0 && Object.keys(stats.judge).length === 0))
		return ["No statistics yet: they start with the first fire or judge call after 0.2.3."];
	const lines = [
		`Since ${stats.since.slice(0, 10)}: ${stats.fires} ${stats.fires === 1 ? "fire" : "fires"}${stats.fires > 0 ? ` · ${listed(stats.by, FIRE_CAUSES)}` : ""}`,
	];
	const settled = Object.values(stats.outcomes).reduce((sum, n) => sum + n, 0);
	if (settled > 0) {
		const acted = options.unlessRan ? ` · acted share${pct(stats.outcomes.acted ?? 0, settled)}` : "";
		lines.push(`Outcomes: ${listed(stats.outcomes, OUTCOMES)}${acted}`);
	}
	const calls = Object.values(stats.judge).reduce((sum, n) => sum + n, 0);
	if (calls > 0)
		lines.push(
			`Judge: ${calls} ${calls === 1 ? "call" : "calls"} · ${listed(stats.judge, JUDGE_ANSWERS)} · average ${seconds(stats.judgeMs / calls)} · longest ${seconds(stats.judgeMaxMs)}`,
		);
	if (Object.keys(stats.models).length > 0)
		lines.push(
			`Models: ${Object.entries(stats.models)
				.sort((a, b) => b[1] - a[1])
				.map(([model, n]) => `${model} ${n}`)
				.join(" · ")}`,
		);
	if (stats.recent.length > 0) {
		lines.push("", "Last fires, newest first:");
		for (const fire of stats.recent)
			lines.push(
				`  ${fire.at.slice(0, 16).replace("T", " ")} “${fire.sentence}” · ${fire.by}${fire.judge === undefined ? "" : ` (judge: ${fire.judge})`} · ${fire.outcome ?? "not settled"}`,
			);
	}
	return lines;
}
