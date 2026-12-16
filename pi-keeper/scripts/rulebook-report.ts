/**
 * What every rule did over the whole session history (docs/adr/0010-rulebook.md,
 * RB-24): fires by cause, outcomes, judge answers and timings, and the model that
 * was answering when a rule fired. The Stats tab in /rules shows the same figures
 * from the time 0.2.3 was installed; this reads the sessions, so it covers before.
 *
 * Read-only. Run: `npm run rulebook-report` (default: ~/.pi/agent/sessions),
 * `npm run rulebook-report -- --dir <sessions dir> --rule <name> --json`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RULE_FIRED_ENTRY, RULE_JUDGED_ENTRY, RULE_OUTCOME_ENTRY } from "../extensions/rulebook.ts";
import { applyUpdate, emptyStats, statsLines, type RuleStats } from "../extensions/rulebook/stats.ts";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
	const at = args.indexOf(name);
	return at === -1 ? undefined : args[at + 1];
};
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const sessionsDir = option("--dir") ?? join(agentDir, "sessions");
const only = option("--rule");
const asJson = args.includes("--json");

/** By `<kind>:<rule>`: a project rule's name is shared across projects here. */
const byRule = new Map<string, RuleStats>();
let files = 0;

const statsOf = (kind: string, rule: string, at: string): RuleStats => {
	const key = `${kind}:${rule}`;
	let stats = byRule.get(key);
	if (stats === undefined) byRule.set(key, (stats = emptyStats(at)));
	return stats;
};

function sessionFiles(dir: string): string[] {
	const out: string[] = [];
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...sessionFiles(path));
		else if (entry.name.endsWith(".jsonl")) out.push(path);
	}
	return out;
}

for (const file of sessionFiles(sessionsDir).sort()) {
	files++;
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		continue;
	}
	let model: string | undefined;
	let at = "";
	for (const line of text.split("\n")) {
		if (line.includes('"assistant"')) {
			try {
				const message = (JSON.parse(line) as { message?: { role?: string; provider?: string; model?: string } }).message;
				if (message?.role === "assistant" && message.provider !== undefined && message.model !== undefined)
					model = `${message.provider}/${message.model}`;
			} catch {
				/* not a message */
			}
			continue;
		}
		if (!line.includes('"pi-keeper-rule-')) continue;
		let entry: { customType?: string; timestamp?: string; data?: Record<string, unknown> };
		try {
			entry = JSON.parse(line) as typeof entry;
		} catch {
			continue;
		}
		const data = entry.data;
		if (data === undefined || typeof data.rule !== "string" || (only !== undefined && data.rule !== only)) continue;
		const kind = typeof data.kind === "string" ? data.kind : "user";
		at = typeof data.at === "string" ? data.at : (entry.timestamp ?? at);
		const key = `${kind}:${data.rule}`;
		if (entry.customType === RULE_FIRED_ENTRY) {
			const fireModel = typeof data.model === "string" ? data.model : model;
			byRule.set(
				key,
				applyUpdate(statsOf(kind, data.rule, at), {
					type: "fire",
					fire: {
						id: `${file}#${at}`,
						at,
						sentence: typeof data.sentence === "string" ? data.sentence : "(not recorded before 0.2.3)",
						by: typeof data.by === "string" ? data.by : "regex",
						...(fireModel === undefined ? {} : { model: fireModel }),
					},
				}),
			);
		} else if (entry.customType === RULE_JUDGED_ENTRY && typeof data.answer === "string") {
			const ms = typeof data.ms === "number" ? data.ms : 0;
			byRule.set(key, applyUpdate(statsOf(kind, data.rule, at), { type: "judged", answer: data.answer, ms }));
		} else if (entry.customType === RULE_OUTCOME_ENTRY && typeof data.outcome === "string") {
			byRule.set(key, applyUpdate(statsOf(kind, data.rule, at), { type: "outcome", id: "", outcome: data.outcome }));
		}
	}
}

if (asJson) {
	console.log(JSON.stringify({ sessions: files, rules: Object.fromEntries(byRule) }, null, 2));
} else {
	console.log(`${files} session files in ${sessionsDir}`);
	if (byRule.size === 0) console.log("No rule fired or was judged in them.");
	for (const [key, stats] of [...byRule].sort((a, b) => b[1].fires - a[1].fires)) {
		console.log("");
		console.log(key);
		// an unless-ran rule is the one with acted outcomes; the report cannot read the rule files of every project
		const lines = statsLines(stats, { unlessRan: (stats.outcomes.acted ?? 0) + (stats.outcomes["no action"] ?? 0) > 0 });
		for (const line of only === undefined ? lines.slice(0, lines.indexOf("") === -1 ? undefined : lines.indexOf("")) : lines)
			console.log(`  ${line}`);
	}
}
