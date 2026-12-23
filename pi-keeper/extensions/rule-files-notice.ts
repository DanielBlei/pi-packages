/**
 * Tells a user who has rulebook rules, and no pi-rulebook, how to keep them running. It only counts files: it
 * compiles no regex and loads no rule, because a project's rule files may not have been reviewed.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findProjectRoot } from "./project-rules/files.ts";

const INSTALL = "pi install npm:pi-rulebook";
const NOTIFIED = Symbol.for("pi-keeper.rule-files-notice.v1");

/** Whether a file is a rule that is on: frontmatter with a `condition:`, and no `enabled: false`. */
export function isActiveRule(text: string): boolean {
	const lines = text.replace(/^\ufeff/, "").split(/\r?\n/);
	if (lines[0]?.trimEnd() !== "---") return false;
	const close = lines.findIndex((line, index) => index > 0 && line.startsWith("---"));
	const fields = lines.slice(1, Math.max(close, 1));
	return fields.some((line) => /^\s*condition\s*:\s*\S/i.test(line)) && !fields.some((line) => /^\s*enabled\s*:\s*false\s*$/i.test(line));
}

function countRules(dir: string): number {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return 0;
	}
	return names.filter((name) => {
		if (!/\.md$/i.test(name) || name === "example-rule.md") return false;
		try {
			return isActiveRule(readFileSync(join(dir, name), "utf8"));
		} catch {
			return false;
		}
	}).length;
}

/** The notice, or undefined when no rule needs it. */
export function ruleFilesNotice(cwd: string, agentDir: string): string | undefined {
	const root = findProjectRoot(cwd);
	const here = countRules(join(agentDir, "pi-keeper", "rules")) + countRules(join(root, ".pi", "rules"));
	const there = countRules(join(agentDir, "pi-rulebook", "rules")) + countRules(join(root, ".pi", "rulebook"));
	const rules = (count: number): string => (count === 1 ? "1 rulebook rule" : `${count} rulebook rules`);
	const lines: string[] = [];
	if (here > 0)
		lines.push(`pi-keeper runs ${rules(here)} of yours. From 0.4.0 it will not: the rulebook is now its own package, pi-rulebook.`);
	if (there > 0) lines.push(`${rules(there)} in pi-rulebook's folders cannot run without pi-rulebook.`);
	return lines.length === 0 ? undefined : [...lines, `To keep them running: ${INSTALL}`].join("\n");
}

/** Show the notice once per session; `/reload` keeps `globalThis`, so it does not repeat it. */
export function notifyRuleFiles(ctx: ExtensionContext, agentDir: string): void {
	if (!ctx.hasUI) return;
	const root = globalThis as Record<symbol, unknown>;
	const known = root[NOTIFIED];
	const notified = known instanceof Set ? known : new Set<unknown>();
	root[NOTIFIED] = notified;
	const id = ctx.sessionManager.getSessionId();
	if (notified.has(id)) return;
	const notice = ruleFilesNotice(ctx.cwd, agentDir);
	if (notice === undefined) return;
	notified.add(id);
	// an "info" notice is one status line, and the "Reloaded" status of /reload replaces it
	ctx.ui.notify(notice, "warning");
}
