/**
 * `<agent dir>/pi-rulebook.json` (docs/adr/0003-beside-pi-keeper.md, FILE-1):
 *
 * - `judgeModel`: the model a rule with `judge: evidence` asks, `provider/id` or a bare id (RB-9).
 * - `ruleJudgeModels`: a rule's own judge model, by the rule file's absolute path (RB-17).
 *
 * A rule file can name neither: what the judge reads goes to that model's provider.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isObject, writeFileAtomic } from "./files.ts";

export const CONFIG_FILE = "pi-rulebook.json";

export interface RulebookConfig {
	readonly judgeModel: string | undefined;
	readonly ruleJudgeModels: Readonly<Record<string, string>>;
	/** What was wrong with the file, one line each. */
	readonly warnings: readonly string[];
}

const defaults = (warnings: string[] = []): RulebookConfig => ({ judgeModel: undefined, ruleJudgeModels: {}, warnings });
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function parseConfig(text: string): RulebookConfig {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		return defaults([`not valid JSON (${reason(error)}); using the defaults`]);
	}
	if (!isObject(value)) return defaults(["does not hold a JSON object; using the defaults"]);
	const warnings: string[] = [];
	let judgeModel: string | undefined;
	if (typeof value.judgeModel === "string") judgeModel = value.judgeModel.trim() || undefined;
	else if (value.judgeModel !== undefined && value.judgeModel !== null)
		warnings.push('judgeModel must be a model like "provider/model-id"; using the session\'s model');
	const ruleJudgeModels: Record<string, string> = {};
	if (isObject(value.ruleJudgeModels)) {
		for (const [file, model] of Object.entries(value.ruleJudgeModels)) {
			if (typeof model === "string" && model.trim() !== "") ruleJudgeModels[file] = model.trim();
			else warnings.push(`ruleJudgeModels: the entry for ${file} must be a model like "provider/model-id"; ignored`);
		}
	} else if (value.ruleJudgeModels !== undefined) warnings.push("ruleJudgeModels must map rule files to models; ignored");
	return { judgeModel, ruleJudgeModels, warnings };
}

/** The config, or the defaults with a warning. Never throws. */
export function loadConfig(agentDir: string): RulebookConfig {
	try {
		return parseConfig(readFileSync(join(agentDir, CONFIG_FILE), "utf8"));
	} catch (error) {
		return defaults((error as NodeJS.ErrnoException).code === "ENOENT" ? [] : [`could not be read (${reason(error)}); using the defaults`]);
	}
}

/** Set one rule's own judge model, or remove it with `undefined`. Keys this package does not know stay. Returns why nothing was saved. */
export function saveRuleJudgeModel(agentDir: string, file: string, model: string | undefined): string | undefined {
	const path = join(agentDir, CONFIG_FILE);
	try {
		let value: unknown = {};
		try {
			value = JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (!isObject(value)) throw new Error("it is not a JSON object");
		const models: Record<string, unknown> = isObject(value.ruleJudgeModels) ? { ...value.ruleJudgeModels } : {};
		if (model === undefined) delete models[file];
		else models[file] = model;
		const { ruleJudgeModels: _old, ...rest } = value;
		writeFileAtomic(
			path,
			`${JSON.stringify(Object.keys(models).length === 0 ? rest : { ...rest, ruleJudgeModels: models }, null, "\t")}\n`,
		);
		return undefined;
	} catch (error) {
		return `${CONFIG_FILE}: nothing was saved (${reason(error)})`;
	}
}
