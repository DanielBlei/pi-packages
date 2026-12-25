/**
 * The regex check (docs/adr/0002-rules-and-evidence.md, RB-25, RB-26): when a rule file is
 * written, which recent replies start or stop firing under the new text?
 *
 * The corpus is the assistant's answers and shell commands in the most recently changed
 * session files, read at most once a minute. Each is matched the way the engine matches it
 * (`ruleSentence`, the scan cap included; `ruleCommand`), under the old rule and the new one.
 *
 * Free of pi types: the caller supplies the sessions folder and the file texts.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RuleFolder } from "./paths.ts";
import { parseRuleFile, RULE_SCAN_CAP, type RuleTrigger, ruleCommand, ruleSentence, quoteSentence, type RulebookRule } from "./rulebook.ts";
import { SHELL_TOOLS } from "./evidence.ts";

export const PROBE_SESSION_FILES = 100;
export const PROBE_ANSWERS = 2_000;
/** A session file larger than this is skipped: reading it would stall the turn. */
const PROBE_FILE_BYTES = 20_000_000;
const CORPUS_TTL_MS = 60_000;
/** Quoted sentences per side on the card; the model gets more. */
export const PROBE_SHOWN = 3;
export const PROBE_SHOWN_TO_MODEL = 8;

/** Something the model did: an answer as plain text, or a shell command. */
export type Sample = string | { readonly command: string };
const triggerOf = (sample: Sample): RuleTrigger => (typeof sample === "string" ? "reply" : "command");

/** The answers and the shell commands of the assistant, newest session first, at most `cap` of each. */
export function readSamples(sessionsRoot: string, files = PROBE_SESSION_FILES, cap = PROBE_ANSWERS): Sample[] {
	const found: { file: string; mtime: number }[] = [];
	const visit = (dir: string, depth: number): void => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory() && depth < 1) visit(path, depth + 1);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				try {
					const stat = statSync(path);
					if (stat.size <= PROBE_FILE_BYTES) found.push({ file: path, mtime: stat.mtimeMs });
				} catch {
					/* gone */
				}
			}
		}
	};
	visit(sessionsRoot, 0);
	found.sort((a, b) => b.mtime - a.mtime);
	const answers: string[] = [];
	const calls: Sample[] = [];
	for (const { file } of found.slice(0, files)) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			if (!line.includes('"assistant"')) continue;
			const content = assistantContent(line);
			const answer = content.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n");
			if (answer !== "" && answers.length < cap) answers.push(answer.length > RULE_SCAN_CAP ? answer.slice(-RULE_SCAN_CAP) : answer);
			for (const { type, name, arguments: input } of content)
				if (type === "toolCall" && SHELL_TOOLS.has(String(name)) && typeof input?.command === "string" && calls.length < cap)
					calls.push({ command: input.command });
			if (answers.length >= cap && calls.length >= cap) return [...answers, ...calls];
		}
	}
	return [...answers, ...calls];
}

type Block = { type?: string; text?: unknown; name?: unknown; arguments?: { command?: unknown } };

/** The content blocks of one session line's assistant message; none for anything else. */
function assistantContent(line: string): Block[] {
	try {
		const message = (JSON.parse(line) as { message?: { role?: string; content?: unknown } }).message;
		return message?.role === "assistant" && Array.isArray(message.content)
			? message.content.filter((block): block is Block => typeof block === "object" && block !== null)
			: [];
	} catch {
		return [];
	}
}

let cached: { root: string; at: number; samples: Sample[] } | undefined;

/** `readSamples`, kept for a minute per sessions folder. */
export function recentSamples(sessionsRoot: string, now = Date.now()): Sample[] {
	if (cached !== undefined && cached.root === sessionsRoot && now - cached.at < CORPUS_TTL_MS) return cached.samples;
	cached = { root: sessionsRoot, at: now, samples: readSamples(sessionsRoot) };
	return cached.samples;
}

export type ProbeResult =
	| { readonly kind: "problem"; readonly problem: string }
	| {
			readonly kind: "compared";
			/** The rule's own examples, which all pass, or it would not load. */
			readonly examples: number;
			readonly answers: number;
			/** What was compared: "replies", "commands" or "answers and commands". */
			readonly reads: string;
			/** It looks at what the user asked, which this check cannot judge. */
			readonly asks: boolean;
			/** Sentences of answers that fire under the new text and did not before. */
			readonly started: readonly string[];
			/** Sentences of answers that fired before and no longer do. */
			readonly stopped: readonly string[];
			/** Answers that fire under both. */
			readonly both: number;
			/** A new rule file: nothing to compare with. */
			readonly fresh: boolean;
			/** The rule is turned off: it fires on nothing. */
			readonly off: boolean;
	  };

/** What `rule` fires on in one sample, requests and evidence left aside. */
function firesOn(rule: RulebookRule | undefined, sample: Sample): string | undefined {
	if (rule === undefined || !rule.on.includes(triggerOf(sample))) return undefined;
	return typeof sample === "string" ? ruleSentence(rule, sample) : ruleCommand(rule, sample.command);
}

/** Compare a rule file's old text (undefined for a new file) with its new one over `samples`. Pure. */
export function probeRule(
	file: string,
	kind: "user" | "project",
	oldText: string | undefined,
	newText: string,
	samples: readonly Sample[],
): ProbeResult {
	const next = parseRuleFile(file, kind, newText);
	if ("problem" in next) return { kind: "problem", problem: next.problem };
	const parsedOld = oldText === undefined ? undefined : parseRuleFile(file, kind, oldText);
	const before: RulebookRule | undefined = parsedOld === undefined || "problem" in parsedOld || !parsedOld.enabled ? undefined : parsedOld;
	const after = next.enabled ? next : undefined;
	const started: string[] = [];
	const stopped: string[] = [];
	let both = 0;
	const on = new Set<RuleTrigger>([...next.on, ...(before?.on ?? [])]);
	const read = samples.filter((sample) => on.has(triggerOf(sample)));
	for (const sample of read) {
		const was = firesOn(before, sample);
		const now = firesOn(after, sample);
		if (was !== undefined && now !== undefined) both++;
		else if (now !== undefined) started.push(quoteSentence(now));
		else if (was !== undefined) stopped.push(quoteSentence(was));
	}
	const reads = [...on].map((trigger) => (trigger === "reply" ? "replies" : "commands")).join(" and ");
	return {
		kind: "compared",
		examples: Object.values(next.examples).reduce((sum, { length }) => sum + length, 0),
		answers: read.length,
		reads,
		asks: next.request !== undefined,
		started,
		stopped,
		both,
		fresh: oldText === undefined,
		off: !next.enabled,
	};
}

const quotes = (sentences: readonly string[], shown: number): string[] => {
	const distinct = [...new Set(sentences)];
	return [
		...distinct.slice(0, shown).map((sentence) => `  “${sentence}”`),
		...(distinct.length > shown ? [`  …and ${distinct.length - shown} more`] : []),
	];
};

/** The check as lines: for the card (`shown` = PROBE_SHOWN) or the model (PROBE_SHOWN_TO_MODEL). */
export function probeLines(name: string, result: ProbeResult, shown = PROBE_SHOWN): string[] {
	if (result.kind === "problem") return [`Rule ${name} would not load: ${result.problem}`];
	const { examples } = result;
	const loads = `Rule ${name} loads${examples === 0 ? "; it has no examples" : examples === 1 ? " and its example passes" : ` and its ${examples} examples pass`}.`;
	if (result.answers === 0) return [loads, `Rule ${name}: no recent ${result.reads} to check it against.`];
	if (result.off)
		return [loads, `Rule ${name} is turned off (enabled: false): it fires on none of ${result.answers} recent ${result.reads}.`];
	const requests = result.asks ? ["Whether you had asked (unless-asked, when-asked) is not part of this check."] : [];
	if (result.fresh)
		return [
			loads,
			`New rule ${name} fires on ${result.started.length} of ${result.answers} recent ${result.reads}.`,
			...quotes(result.started, shown),
			...requests,
		];
	const lines = [
		loads,
		`Rule ${name} on ${result.answers} recent ${result.reads}: ${result.started.length} start firing, ${result.stopped.length} stop, ${result.both} fire as before.`,
	];
	if (result.started.length > 0) lines.push("Starts firing:", ...quotes(result.started, shown));
	if (result.stopped.length > 0) lines.push("Stops firing:", ...quotes(result.stopped, shown));
	return [...lines, ...requests];
}

/** The rule folder `path` is a rule file of: a `.md` file directly inside it (RB-25). */
export function ruleFolderOf(path: string, folders: readonly RuleFolder[]): RuleFolder | undefined {
	return /\.md$/i.test(path) ? folders.find(({ dir }) => dirname(resolve(path)) === dir) : undefined;
}
