/**
 * Copies what pi-keeper kept for its rulebook, once (docs/adr/0003-beside-pi-keeper.md, FILE-4 and FILE-5;
 * docs/adr/0004-trust.md, TRUST-4). pi-keeper's files are only read. A file this package already has is never
 * replaced, so two pi processes that start together cannot undo each other.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_FILE, parseConfig } from "./config.ts";
import { createFile, ensureStateDir, isObject, stateFile } from "./files.ts";
import { OLD_PROJECT_RULE_DIR } from "./paths.ts";
import { RULE_FILE } from "./rulebook.ts";
import { TRUST_FILE } from "./trust.ts";

export const IMPORT_MARKER = "imported.json";

const keeperFile = (agentDir: string, name: string): string => join(agentDir, "pi-keeper", name);

/** A rule file of a project, not the project's permission rules: pi-keeper keeps the approvals of both in one file. */
const isRuleFile = (path: string): boolean => RULE_FILE.test(path) && dirname(path).endsWith(join("/", OLD_PROJECT_RULE_DIR));

interface Source {
	readonly from: string;
	readonly to: string;
	/** What to keep of it; undefined when there is nothing. */
	readonly keep: (data: Record<string, unknown>) => unknown;
}

const sources = (agentDir: string): Source[] => [
	{
		from: join(agentDir, "pi-keeper.json"),
		to: join(agentDir, CONFIG_FILE),
		keep: (data) => {
			const { judgeModel, ruleJudgeModels } = parseConfig(
				JSON.stringify({ judgeModel: data.judgeModel, ruleJudgeModels: data.ruleJudgeModels }),
			);
			if (judgeModel === undefined && Object.keys(ruleJudgeModels).length === 0) return undefined;
			return { judgeModel, ruleJudgeModels };
		},
	},
	...["rule-stats.json", "rule-fires.json"].map((name) => ({
		from: keeperFile(agentDir, name),
		to: stateFile(agentDir, name),
		keep: (data: Record<string, unknown>) => data,
	})),
	{
		from: keeperFile(agentDir, TRUST_FILE),
		to: stateFile(agentDir, TRUST_FILE),
		keep: (data) => {
			const rules = Object.entries(data).filter(([path, hash]) => isRuleFile(path) && typeof hash === "string");
			return rules.length === 0 ? undefined : Object.fromEntries(rules);
		},
	},
];

/** Run the import if it has not run yet. Returns one line per thing that could not be copied. Never throws. */
export function importFromKeeper(agentDir: string): string[] {
	const problems: string[] = [];
	const failed = (file: string, error: unknown): void => {
		problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
	};
	const marker = stateFile(agentDir, IMPORT_MARKER);
	try {
		if (existsSync(marker)) return problems;
		ensureStateDir(agentDir);
	} catch (error) {
		failed(marker, error);
		return problems;
	}
	for (const { from, to, keep } of sources(agentDir)) {
		try {
			const data: unknown = JSON.parse(readFileSync(from, "utf8"));
			if (!isObject(data)) throw new Error("not a JSON object");
			const kept = keep(data);
			if (kept !== undefined) createFile(to, `${JSON.stringify(kept, null, "\t")}\n`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed(from, error);
		}
	}
	try {
		createFile(marker, `${JSON.stringify({ from: "pi-keeper", at: new Date().toISOString() })}\n`);
	} catch (error) {
		failed(marker, error);
	}
	return problems;
}
