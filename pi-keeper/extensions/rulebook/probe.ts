/**
 * The regex check (docs/adr/0010-rulebook.md, RB-25, RB-26): when a rule file is
 * written, which recent answers start or stop firing under the new text?
 *
 * The corpus is the assistant answers of the most recently changed session files,
 * read at most once a minute. Each answer is matched the way a turn end matches it
 * (`ruleSentence`, the scan cap included), under the old rule and the new one.
 *
 * Free of pi types: the caller supplies the sessions folder and the file texts.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { parseRuleFile, RULE_SCAN_CAP, ruleSentence, quoteSentence, type RulebookRule } from "../rulebook.ts";

export const PROBE_SESSION_FILES = 100;
export const PROBE_ANSWERS = 2_000;
/** A session file larger than this is skipped: reading it would stall the dialog. */
const PROBE_FILE_BYTES = 20_000_000;
const CORPUS_TTL_MS = 60_000;
/** Quoted sentences per side in the dialog and on the card; the model gets more. */
export const PROBE_SHOWN = 3;
export const PROBE_SHOWN_TO_MODEL = 8;

/** The text of each assistant message, newest session first. */
export function readAnswers(sessionsRoot: string, files = PROBE_SESSION_FILES, cap = PROBE_ANSWERS): string[] {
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
	for (const { file } of found.slice(0, files)) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			if (!line.includes('"assistant"')) continue;
			const answer = answerText(line);
			if (answer !== "") answers.push(answer.length > RULE_SCAN_CAP ? answer.slice(-RULE_SCAN_CAP) : answer);
			if (answers.length >= cap) return answers;
		}
	}
	return answers;
}

/** The text blocks of one session line's assistant message; "" for anything else. */
export function answerText(line: string): string {
	try {
		const message = (JSON.parse(line) as { message?: { role?: string; content?: unknown } }).message;
		if (message?.role !== "assistant" || !Array.isArray(message.content)) return "";
		return message.content
			.flatMap((block: { type?: string; text?: unknown }) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
			.join("\n");
	} catch {
		return "";
	}
}

let cached: { root: string; at: number; answers: string[] } | undefined;

/** `readAnswers`, kept for a minute per sessions folder. */
export function recentAnswers(sessionsRoot: string, now = Date.now()): string[] {
	if (cached !== undefined && cached.root === sessionsRoot && now - cached.at < CORPUS_TTL_MS) return cached.answers;
	cached = { root: sessionsRoot, at: now, answers: readAnswers(sessionsRoot) };
	return cached.answers;
}

export type ProbeResult =
	| { readonly kind: "problem"; readonly problem: string }
	| {
			readonly kind: "compared";
			readonly answers: number;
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

/** Compare a rule file's old text (undefined for a new file) with its new one over `answers`. Pure. */
export function probeRule(
	file: string,
	kind: "user" | "project",
	oldText: string | undefined,
	newText: string,
	answers: readonly string[],
): ProbeResult {
	const next = parseRuleFile(file, kind, newText);
	if ("problem" in next) return { kind: "problem", problem: next.problem };
	const parsedOld = oldText === undefined ? undefined : parseRuleFile(file, kind, oldText);
	const before: RulebookRule | undefined = parsedOld === undefined || "problem" in parsedOld || !parsedOld.enabled ? undefined : parsedOld;
	const after = next.enabled ? next : undefined;
	const started: string[] = [];
	const stopped: string[] = [];
	let both = 0;
	for (const answer of answers) {
		const was = before === undefined ? undefined : ruleSentence(before, answer);
		const now = after === undefined ? undefined : ruleSentence(after, answer);
		if (was !== undefined && now !== undefined) both++;
		else if (now !== undefined) started.push(quoteSentence(now));
		else if (was !== undefined) stopped.push(quoteSentence(was));
	}
	return { kind: "compared", answers: answers.length, started, stopped, both, fresh: oldText === undefined, off: !next.enabled };
}

const quotes = (sentences: readonly string[], shown: number): string[] => {
	const distinct = [...new Set(sentences)];
	return [
		...distinct.slice(0, shown).map((sentence) => `  “${sentence}”`),
		...(distinct.length > shown ? [`  …and ${distinct.length - shown} more`] : []),
	];
};

/** The check as lines: for the dialog and the card (`shown` = PROBE_SHOWN) or the model (PROBE_SHOWN_TO_MODEL). */
export function probeLines(name: string, result: ProbeResult, shown = PROBE_SHOWN): string[] {
	if (result.kind === "problem") return [`Rule ${name} would not load: ${result.problem}`];
	if (result.answers === 0) return [`Rule ${name}: no recent answers to check it against.`];
	if (result.off) return [`Rule ${name} is turned off (enabled: false): it fires on none of ${result.answers} recent answers.`];
	if (result.fresh)
		return [`New rule ${name} fires on ${result.started.length} of ${result.answers} recent answers.`, ...quotes(result.started, shown)];
	const lines = [
		`Rule ${name} on ${result.answers} recent answers: ${result.started.length} start firing, ${result.stopped.length} stop, ${result.both} fire as before.`,
	];
	if (result.started.length > 0) lines.push("Starts firing:", ...quotes(result.started, shown));
	if (result.stopped.length > 0) lines.push("Stops firing:", ...quotes(result.stopped, shown));
	return lines;
}

/** Whether `path` is a rule file of the user folder or this project's `.pi/rules`, and which kind (RB-25). */
export function ruleFileKind(path: string, userDir: string, projectDir: string): "user" | "project" | undefined {
	if (!/\.md$/i.test(path)) return undefined;
	const absolute = resolve(path);
	const inside = (dir: string): boolean =>
		absolute.startsWith(`${resolve(dir)}${sep}`) && !absolute.slice(resolve(dir).length + 1).includes(sep);
	if (inside(userDir)) return "user";
	if (inside(projectDir)) return "project";
	return undefined;
}

/** The edit tool's own matching, as far as the prediction needs it: smart quotes, dashes and ellipses normalize one character to one character, so an offset in the normalized text is the same offset in the original. */
const normalizeQuotes = (text: string): string =>
	text
		.replace(/[\u2018\u2019]/g, "'")
		.replace(/[\u201c\u201d]/g, '"')
		.replace(/[\u2013\u2014]/g, "-")
		.replace(/\u2026/g, ".");

/**
 * The text a write or edit call leaves in a file: the write's content, or the
 * edits applied to the original text, each located there exactly as the edit
 * tool does. Every `oldText` must appear exactly once — an ambiguous or missing
 * match fails the call, so it predicts nothing — and smart quotes match their
 * normalized form. Overlapping matches fail the call as well.
 */
export function textAfter(
	toolName: string,
	input: Record<string, unknown>,
	oldText: string | undefined,
	edits: readonly { oldText: string; newText: string }[] | undefined,
): string | undefined {
	if (toolName === "write") return typeof input.content === "string" ? input.content : undefined;
	if (toolName !== "edit" || oldText === undefined || edits === undefined) return undefined;
	const text = oldText.replace(/\r\n?/g, "\n");
	const normalized = normalizeQuotes(text);
	// every edit is located in the original text, not in an earlier edit's
	// result: the edit tool matches all oldText values against the original
	const spans: { at: number; end: number; newText: string }[] = [];
	for (const edit of edits) {
		const needle = normalizeQuotes(edit.oldText);
		const at = normalized.indexOf(needle);
		if (at === -1) return undefined;
		// not unique: the edit tool fails the call, so there is nothing to predict
		if (normalized.indexOf(needle, at + 1) !== -1) return undefined;
		spans.push({ at, end: at + needle.length, newText: edit.newText });
	}
	spans.sort((a, b) => a.at - b.at);
	// overlapping matches fail the call as well
	for (let i = 1; i < spans.length; i++) if (spans[i - 1].end > spans[i].at) return undefined;
	let out = "";
	let at = 0;
	for (const span of spans) {
		out += text.slice(at, span.at) + span.newText;
		at = span.end;
	}
	return out + text.slice(at);
}
