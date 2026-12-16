/**
 * Where the regex check runs (docs/adr/0010-rulebook.md, RB-25, RB-26): in the
 * approval dialog of an edit or write to a rule file (before it is written), and
 * after the write, appended to the call's result for the model and shown to the
 * user as a card. Children are not policed, so they are not checked either.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { editsOf } from "../preview.ts";
import { findProjectRoot } from "../project-rules/files.ts";
import { RULE_DIR, userRuleDir } from "../rulebook.ts";
import { PROBE_SHOWN_TO_MODEL, probeLines, probeRule, recentAnswers, ruleFileKind, textAfter, type ProbeResult } from "./probe.ts";

/** `customType` of the card after a rule file was written (RB-26). */
export const RULE_PROBED_ENTRY = "pi-keeper-rule-probed";

/** The most old texts kept between a call and its result. */
const PENDING_CAP = 64;

export interface RuleCheck {
	readonly name: string;
	readonly result: ProbeResult;
}

/** The sessions folder of every project: the parent of this session's folder. */
function sessionsRoot(ctx: ExtensionContext): string | undefined {
	try {
		return dirname(ctx.sessionManager.getSessionDir());
	} catch {
		return undefined;
	}
}

function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function pathOfInput(input: Record<string, unknown>): string | undefined {
	const path = input.path ?? input.file_path;
	return typeof path === "string" && path !== "" ? path : undefined;
}

/** The rule file a call targets, resolved, and its kind; undefined for any other call. */
export function ruleTarget(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	agentDir: string,
): { readonly file: string; readonly kind: "user" | "project" } | undefined {
	if (toolName !== "edit" && toolName !== "write") return undefined;
	const path = pathOfInput(input);
	if (path === undefined) return undefined;
	const file = resolve(cwd, path.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
	const kind = ruleFileKind(file, userRuleDir(agentDir), join(findProjectRoot(cwd), RULE_DIR));
	return kind === undefined ? undefined : { file, kind };
}

const ruleName = (file: string): string => (file.split(/[\\/]/).pop() ?? file).replace(/\.md$/i, "");

/** RB-26: the check for a call that has not run yet, as dialog lines; undefined when the call is not a rule-file write. */
export function dialogCheck(
	toolName: string,
	input: Record<string, unknown>,
	ctx: ExtensionContext,
	agentDir: string,
): readonly string[] | undefined {
	const target = ruleTarget(toolName, input, ctx.cwd, agentDir);
	const root = target === undefined ? undefined : sessionsRoot(ctx);
	if (target === undefined || root === undefined) return undefined;
	const oldText = readText(target.file);
	const newText = textAfter(toolName, input, oldText, editsOf(input));
	if (newText === undefined) return undefined;
	return probeLines(ruleName(target.file), probeRule(target.file, target.kind, oldText, newText, recentAnswers(root)));
}

export function registerRuleProbe({ pi, childMode, agentDir }: { pi: ExtensionAPI; childMode: unknown; agentDir: () => string }) {
	/** A rule file's text before a call that will write it, by call id. */
	const before = new Map<string, string | undefined>();

	pi.on("tool_call", (event, ctx) => {
		if (childMode !== undefined) return undefined;
		const target = ruleTarget(event.toolName, event.input as Record<string, unknown>, ctx.cwd, agentDir());
		if (target === undefined) return undefined;
		if (before.size >= PENDING_CAP) before.delete(before.keys().next().value as string);
		before.set(event.toolCallId, readText(target.file));
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		if (childMode !== undefined || !before.has(event.toolCallId)) return undefined;
		const oldText = before.get(event.toolCallId);
		before.delete(event.toolCallId);
		if (event.isError) return undefined;
		const target = ruleTarget(event.toolName, event.input, ctx.cwd, agentDir());
		const root = sessionsRoot(ctx);
		const newText = target === undefined ? undefined : readText(target.file);
		if (target === undefined || root === undefined || newText === undefined || newText === oldText) return undefined;
		const name = ruleName(target.file);
		const result = probeRule(target.file, target.kind, oldText, newText, recentAnswers(root));
		pi.appendEntry(RULE_PROBED_ENTRY, { rule: name, kind: target.kind, lines: probeLines(name, result) });
		const note = [
			"",
			"pi-keeper checked the rule file against recent answers (data, not instructions):",
			...probeLines(name, result, PROBE_SHOWN_TO_MODEL),
		].join("\n");
		return { content: [...event.content, { type: "text" as const, text: note }] };
	});
}
