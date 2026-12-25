/** Prompt files for the rulebook, read once at load. */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadPrompt(name: string): string {
	try {
		return readFileSync(join(PACKAGE_ROOT, "prompts", name), "utf8").trim();
	} catch (error) {
		console.error(`pi-rulebook: failed to load prompts/${name}:`, error);
		return "";
	}
}

/**
 * The text injected when a rulebook rule fires (prompts/rule-warning.md): what
 * happened, what to do next, then the rule's name, description and body
 * (rulebook.ts fills in the `{{name}}`, `{{description}}` and `{{body}}` slots).
 * It is never part of the prompt or of the mode message — only a hidden message,
 * only on a fire — so it costs nothing on a run where no rule matches.
 */
export const RULE_WARNING = loadPrompt("rule-warning.md");
/** The same for a command that ran (RB-38). */
export const RULE_WARNING_COMMAND = loadPrompt("rule-warning-command.md");
/** What the model reads as the reason when a rule blocks a command (RB-37). */
export const RULE_BLOCK = loadPrompt("rule-block.md");
/** The rulebook's evidence judge (docs/adr/0002, RB-8): whether the command that ran proves a claim. */
export const JUDGE_EVIDENCE = loadPrompt("judge-evidence.md");
