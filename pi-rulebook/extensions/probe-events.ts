/** Checks a rule file right after it was written: the result goes to the model with the call, and to the user as a card (docs/adr/0002-rules-and-evidence.md, RB-25 and RB-26). */

import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type RuleKind, ruleFolders } from "./paths.ts";
import { PROBE_SHOWN_TO_MODEL, probeLines, recentSamples, ruleFolderOf, type Sample } from "./probe.ts";
import { boundedProbe } from "./probe-run.ts";
import { readRuleText } from "./rulebook.ts";

/** `customType` of the card after a rule file was written (RB-26). */
export const RULE_PROBED_ENTRY = "pi-rulebook-probed";
export const PROBED_TYPES = [RULE_PROBED_ENTRY, "pi-keeper-rule-probed"];

/** The most old texts kept between a call and its result. */
const PENDING_CAP = 64;

/** The answers and commands to check against: of every project, or of the folder itself when the user chose one. None without a session file. */
function samplesOf(ctx: ExtensionContext): Sample[] {
	let dir: string;
	try {
		dir = ctx.sessionManager.getSessionDir();
	} catch {
		return [];
	}
	if (dir === "") return [];
	const all = join(getAgentDir(), "sessions");
	return recentSamples(dirname(resolve(dir)) === resolve(all) ? all : dir);
}

function readText(path: string): string | undefined {
	try {
		return readRuleText(path);
	} catch {
		return undefined;
	}
}

function pathOfInput(input: Record<string, unknown>): string | undefined {
	const path = input.path ?? input.file_path;
	return typeof path === "string" && path !== "" ? path : undefined;
}

/** The rule file a call writes, resolved, and its kind; undefined for any other call. */
function ruleTarget(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
): { readonly file: string; readonly kind: RuleKind } | undefined {
	if (toolName !== "edit" && toolName !== "write") return undefined;
	const path = pathOfInput(input);
	if (path === undefined) return undefined;
	const file = resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()));
	const folder = ruleFolderOf(file, ruleFolders(cwd, getAgentDir()));
	return folder === undefined ? undefined : { file, kind: folder.kind };
}

const ruleName = (file: string): string => basename(file).replace(/\.md$/i, "");

/** The line shown where the check's lines would be when it did not run (RB-26). */
const probeSkipped = (name: string, why: "timeout" | "failed"): string =>
	why === "timeout"
		? `Rule ${name}: the check against recent replies did not finish in time, so its condition may be too slow. A rule that runs for over a second on one answer is left out.`
		: `Rule ${name}: the check against recent replies could not run, so it was skipped.`;

export function registerRuleProbe(pi: ExtensionAPI, runs: (ctx: ExtensionContext) => boolean): void {
	/** A rule file's text before a call that will write it, by call id. */
	const before = new Map<string, string | undefined>();

	pi.on("tool_call", (event, ctx) => {
		if (!runs(ctx)) return undefined;
		const target = ruleTarget(event.toolName, event.input as Record<string, unknown>, ctx.cwd);
		if (target === undefined) return undefined;
		if (before.size >= PENDING_CAP) before.delete(before.keys().next().value as string);
		before.set(event.toolCallId, readText(target.file));
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		if (!before.has(event.toolCallId)) return undefined;
		const oldText = before.get(event.toolCallId);
		before.delete(event.toolCallId);
		if (event.isError) return undefined;
		const target = ruleTarget(event.toolName, event.input, ctx.cwd);
		const newText = target === undefined ? undefined : readText(target.file);
		if (target === undefined || newText === undefined || newText === oldText) return undefined;
		const name = ruleName(target.file);
		const run = boundedProbe(target.file, target.kind, oldText, newText, samplesOf(ctx));
		const lines = "skipped" in run ? [probeSkipped(name, run.skipped)] : probeLines(name, run.result);
		pi.appendEntry(RULE_PROBED_ENTRY, { rule: name, kind: target.kind, lines });
		const note = [
			"",
			"pi-rulebook checked the rule file and its examples, and ran it on recent sessions (data, not instructions):",
			...("skipped" in run ? lines : probeLines(name, run.result, PROBE_SHOWN_TO_MODEL)),
		].join("\n");
		return { content: [...event.content, { type: "text" as const, text: note }] };
	});
}
