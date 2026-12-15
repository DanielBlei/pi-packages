/** Prompt files, read once at load. */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// this file is extensions/modes/prompts.ts; prompts/ sits next to extensions/
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadPrompt(name: string): string {
	try {
		return readFileSync(join(PACKAGE_ROOT, "prompts", name), "utf8").trim();
	} catch (error) {
		console.error(`pi-keeper: failed to load prompts/${name}:`, error);
		return "";
	}
}

/** Mode a pi-subagents child is forced into (auto only when enabled and its asks can relay). */
export type ChildMode = "plan" | "default" | "auto";

/** System prompt of a subagent child, instead of its mode's prompt (prompts/child-<mode>.md). */
export const CHILD_PROMPTS: Record<ChildMode, string> = {
	plan: loadPrompt("child-plan.md"),
	default: loadPrompt("child-default.md"),
	auto: loadPrompt("child-auto.md"),
};

/**
 * The mode-independent half of everything the models are told (prompts/contract.md):
 * the permission layer, "the newest message wins", the gates that hold in every
 * mode, rejection and privilege handling, the scratch convention. This is the only
 * part of our text that goes into the system prompt, so it must be identical on
 * every run; prompt-blocks.ts appends the rtk nudge and the todo path to it.
 */
export const CONTRACT = loadPrompt("contract.md");

/**
 * The text injected when a rulebook rule fires (prompts/rule-warning.md): what
 * happened, what to do next, then the rule's name, description and body
 * (rulebook.ts fills in the `{{name}}`, `{{description}}` and `{{body}}` slots).
 * It is never part of the prompt or of the mode message — only a hidden message,
 * only on a fire — so it costs nothing on a run where no rule matches.
 */
export const RULE_WARNING = loadPrompt("rule-warning.md");
/** The rulebook judge (docs/adr/0010, RB-8): whether a sentence breaks a rule, and whether what ran backs a claim. */
export const JUDGE_FIRE = loadPrompt("judge-fire.md");
export const JUDGE_ACT = loadPrompt("judge-act.md");
