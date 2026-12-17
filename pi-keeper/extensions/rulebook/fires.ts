/**
 * Lifetime fire counts for rulebook rules, kept in
 * `<agent dir>/pi-keeper/rule-fires.json`:
 *
 *   { "version": 1, "user": { "<rule>": 12 }, "projects": { "<sha256(project root)>": { "<rule>": 3 } } }
 *
 * A user rule is counted across all projects, a project rule per project.
 * The file is re-read right before every increment (another session may have
 * written it), written atomically (temp file + rename) with mode 0600 in a 0700
 * directory. A missing, unreadable or malformed file reads as empty, and a
 * failed write is ignored: a fire must never fail because of its count.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { findProjectRoot, sha256 } from "../project-rules/files.ts";

interface Counts {
	user: Record<string, number>;
	projects: Record<string, Record<string, number>>;
}

export interface RuleFires extends Counts {
	version: 1;
	/** Fires of `unless-ran` rules the model acted on (docs/adr/0010, RB-6); absent in files from before 0.2.3. */
	acted: Counts;
}

export type RuleKind = "user" | "project";

export const ruleFiresFile = (agentDir: string): string => join(agentDir, "pi-keeper", "rule-fires.json");

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Only positive whole numbers survive; a hand-edited or damaged entry is dropped. */
function cleanCounts(value: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (!isObject(value)) return out;
	for (const [name, count] of Object.entries(value))
		if (typeof count === "number" && Number.isInteger(count) && count > 0) out[name] = count;
	return out;
}

/** The store; anything missing, unreadable or malformed reads as empty. Never throws. */
const cleanScope = (value: unknown): Counts => {
	const out: Counts = { user: {}, projects: {} };
	if (!isObject(value)) return out;
	out.user = cleanCounts(value.user);
	if (isObject(value.projects)) for (const [key, counts] of Object.entries(value.projects)) out.projects[key] = cleanCounts(counts);
	return out;
};

const emptyStore = (): RuleFires => ({ version: 1, user: {}, projects: {}, acted: { user: {}, projects: {} } });

export function readRuleFires(agentDir: string): RuleFires {
	try {
		const parsed: unknown = JSON.parse(readFileSync(ruleFiresFile(agentDir), "utf8"));
		if (!isObject(parsed)) return emptyStore();
		return { version: 1, ...cleanScope(parsed), acted: cleanScope(parsed.acted) };
	} catch {
		return emptyStore();
	}
}

/** The lifetime counts that apply here: the user rules' (global) and this project's. */
export function ruleFireCounts(agentDir: string, cwd: string): { user: Record<string, number>; project: Record<string, number> } {
	return countsHere(agentDir, cwd, (store) => store);
}

/** The lifetime `acted` counts that apply here (RB-6). */
export function ruleActedCounts(agentDir: string, cwd: string): { user: Record<string, number>; project: Record<string, number> } {
	return countsHere(agentDir, cwd, (store) => store.acted);
}

function countsHere(
	agentDir: string,
	cwd: string,
	scope: (store: RuleFires) => Counts,
): { user: Record<string, number>; project: Record<string, number> } {
	try {
		const counts = scope(readRuleFires(agentDir));
		return { user: counts.user, project: counts.projects[sha256(findProjectRoot(cwd))] ?? {} };
	} catch {
		return { user: {}, project: {} };
	}
}

/** Count one acted-on fire; returns the new count, or undefined when it could not be saved. Never throws. */
export function recordRuleActed(agentDir: string, cwd: string, kind: RuleKind, name: string): number | undefined {
	return bump(agentDir, cwd, kind, name, (store) => store.acted);
}

/** Count one fire; returns the new count, or undefined when it could not be saved. Never throws. */
export function recordRuleFire(agentDir: string, cwd: string, kind: RuleKind, name: string): number | undefined {
	return bump(agentDir, cwd, kind, name, (store) => store);
}

function bump(agentDir: string, cwd: string, kind: RuleKind, name: string, scope: (store: RuleFires) => Counts): number | undefined {
	const file = ruleFiresFile(agentDir);
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		const store = readRuleFires(agentDir);
		const target = scope(store);
		let counts = target.user;
		if (kind === "project") {
			const key = sha256(findProjectRoot(cwd));
			counts = target.projects[key] ?? (target.projects[key] = {});
		}
		const next = (Object.hasOwn(counts, name) ? counts[name] : 0) + 1;
		counts[name] = next;
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		try {
			chmodSync(dirname(file), 0o700);
		} catch {
			/* not ours to change */
		}
		writeFileSync(temp, `${JSON.stringify(store, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temp, file);
		return next;
	} catch {
		try {
			unlinkSync(temp);
		} catch {
			/* nothing to clean */
		}
		return undefined;
	}
}
