/** The four rule folders (docs/adr/0003-beside-pi-keeper.md, FILE-2 and FILE-3): loading, the review, the regex check and `/rules` all read this list. */

import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { findProjectRoot } from "./project.ts";

export type RuleKind = "user" | "project";

export interface RuleFolder {
	readonly dir: string;
	readonly kind: RuleKind;
}

/** Where a project keeps new rules, relative to its root. */
export const PROJECT_RULE_DIR = join(".pi", "rulebook");
/** Where pi-keeper kept them. Other packages read this folder too. */
export const OLD_PROJECT_RULE_DIR = join(".pi", "rules");

/** The user's folder for new rules. */
export const userRuleDir = (agentDir: string): string => resolve(agentDir, "pi-rulebook", "rules");
/** The same, as the user reads it. */
export const shownUserRuleDir = (agentDir: string): string => {
	const dir = userRuleDir(agentDir);
	return dir.startsWith(join(homedir(), sep)) ? join("~", relative(homedir(), dir)) : dir;
};
/** pi-keeper's user folder: read, and changed only when the user edits a rule in it (FILE-4). */
export const oldUserRuleDir = (agentDir: string): string => resolve(agentDir, "pi-keeper", "rules");

/** Every rule folder, in the order that decides between two rules of one name. */
export function ruleFolders(cwd: string, agentDir: string): readonly RuleFolder[] {
	const root = findProjectRoot(cwd);
	return [
		{ dir: userRuleDir(agentDir), kind: "user" },
		{ dir: oldUserRuleDir(agentDir), kind: "user" },
		{ dir: resolve(root, PROJECT_RULE_DIR), kind: "project" },
		{ dir: resolve(root, OLD_PROJECT_RULE_DIR), kind: "project" },
	];
}
