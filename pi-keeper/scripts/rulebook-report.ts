/**
 * What every rule did over the whole session history (docs/adr/0010-rulebook.md,
 * RB-24): fires by cause, outcomes, judge answers and timings, and the model that
 * was answering when a rule fired. The Stats tab in /rules shows the same figures
 * from the time 0.2.3 was installed; this reads the sessions, so it covers before.
 *
 * Read-only. Run: `npm run rulebook-report` (default: ~/.pi/agent/sessions),
 * `npm run rulebook-report -- --dir <sessions dir> --rule <name> --json`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RULE_FIRED_ENTRY, RULE_JUDGED_ENTRY, RULE_OUTCOME_ENTRY } from "../extensions/rulebook/rulebook.ts";
import { applyUpdate, emptyStats, statsLines, type RuleStats } from "../extensions/rulebook/stats.ts";
import { sanitizeForTerminal } from "../extensions/preview.ts";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
	const at = args.indexOf(name);
	return at === -1 ? undefined : args[at + 1];
};
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const sessionsDir = option("--dir") ?? join(agentDir, "sessions");
const only = option("--rule");
const asJson = args.includes("--json");

// an explicit --dir that cannot be read is an error, not a silent empty report; a
// readable empty directory still reports zero sessions
if (args.includes("--dir")) {
	try {
		if (!statSync(sessionsDir).isDirectory()) throw new Error("not a directory");
	} catch (error) {
		console.error(`rulebook-report: cannot read ${sessionsDir}: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}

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

/** One rule event read from a session line, before the events are ordered by their time. */
interface RuleEvent {
	readonly at: string;
	readonly customType: string;
	readonly kind: string;
	readonly rule: string;
	readonly data: Record<string, unknown>;
	/** The model that was answering, for a fire that names none (pre-0.2.3 records). */
	readonly model?: string;
}

const events: RuleEvent[] = [];
/** Entry identities seen, so a fork's copied entries are not counted twice. */
const seen = new Set<string>();

for (const file of sessionFiles(sessionsDir).sort()) {
	files++;
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		continue;
	}
	let model: string | undefined;
	for (const line of text.split("\n")) {
		if (!line.includes('"pi-keeper-rule-') && !line.includes('"assistant"')) continue;
		let parsed: {
			message?: { role?: string; provider?: string; model?: string };
			customType?: string;
			id?: string;
			timestamp?: string;
			data?: Record<string, unknown>;
		};
		try {
			parsed = JSON.parse(line) as typeof parsed;
		} catch {
			continue;
		}
		// `null` parses fine and reaches the field reads: skip it like a failed parse
		if (parsed === null || typeof parsed !== "object") continue;
		if (parsed.message?.role === "assistant") {
			if (parsed.message.provider !== undefined && parsed.message.model !== undefined)
				model = `${parsed.message.provider}/${parsed.message.model}`;
			continue;
		}
		const data = parsed.data;
		if (data === undefined || data === null || typeof data.rule !== "string" || (only !== undefined && data.rule !== only)) continue;
		// a fork's copied entries keep their id: count each identity once, whichever file carries it
		const identity = `${typeof parsed.id === "string" && parsed.id !== "" ? parsed.id : file}@${parsed.timestamp ?? ""}`;
		if (seen.has(identity)) continue;
		seen.add(identity);
		events.push({
			at: typeof data.at === "string" ? data.at : (parsed.timestamp ?? ""),
			customType: parsed.customType ?? "",
			kind: typeof data.kind === "string" ? data.kind : "user",
			rule: data.rule,
			data,
			...(model === undefined ? {} : { model }),
		});
	}
}

// path order is not time order across project folders: order by the event's own
// time, so `since` is the first event and the recent fires are the newest ten
events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

for (const event of events) {
	const key = `${event.kind}:${event.rule}`;
	if (event.customType === RULE_FIRED_ENTRY) {
		const fireModel = typeof event.data.model === "string" ? event.data.model : event.model;
		byRule.set(
			key,
			applyUpdate(statsOf(event.kind, event.rule, event.at), {
				type: "fire",
				fire: {
					// the same id the live statistics and the outcome entry use
					id: `${event.at}#${event.rule}`,
					at: event.at,
					sentence: typeof event.data.sentence === "string" ? event.data.sentence : "(not recorded before 0.2.3)",
					by: typeof event.data.by === "string" ? event.data.by : "regex",
					...(fireModel === undefined ? {} : { model: fireModel }),
				},
			}),
		);
	} else if (event.customType === RULE_JUDGED_ENTRY && typeof event.data.answer === "string") {
		const ms = typeof event.data.ms === "number" ? event.data.ms : 0;
		byRule.set(key, applyUpdate(statsOf(event.kind, event.rule, event.at), { type: "judged", answer: event.data.answer, ms }));
	} else if (event.customType === RULE_OUTCOME_ENTRY && typeof event.data.outcome === "string") {
		const stats = statsOf(event.kind, event.rule, event.at);
		// an outcome entry written with its fire's id matches that fire; one written
		// before the id was kept names no fire and matches the newest unsettled one
		const settled =
			typeof event.data.id === "string" && event.data.id !== ""
				? event.data.id
				: (stats.recent.find((fire) => fire.outcome === undefined)?.id ?? "");
		byRule.set(key, applyUpdate(stats, { type: "outcome", id: settled, outcome: event.data.outcome }));
	}
}

if (asJson) {
	console.log(JSON.stringify({ sessions: files, rules: Object.fromEntries(byRule) }, null, 2));
} else {
	console.log(`${files} session files in ${sessionsDir}`);
	if (byRule.size === 0) console.log("No rule fired or was judged in them.");
	for (const [key, stats] of [...byRule].sort((a, b) => b[1].fires - a[1].fires)) {
		console.log("");
		console.log(sanitizeForTerminal(key));
		// an unless-ran rule is the one with acted outcomes; the report cannot read the rule files of every project
		const lines = statsLines(stats, { unlessRan: (stats.outcomes.acted ?? 0) + (stats.outcomes["no action"] ?? 0) > 0 });
		for (const line of only === undefined ? lines.slice(0, lines.indexOf("") === -1 ? undefined : lines.indexOf("")) : lines)
			console.log(`  ${sanitizeForTerminal(line)}`);
	}
}
