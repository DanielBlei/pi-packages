/**
 * Where the regex check runs (docs/adr/0010-rulebook.md, RB-25, RB-26): in the
 * approval dialog of an edit or write to a rule file (before it is written), and
 * after the write, appended to the call's result for the model and shown to the
 * user as a card. Children are not policed, so they are not checked either.
 */

import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { editsOf } from "./edit-shape.ts";
import { findProjectRoot } from "../project-rules/files.ts";
import { RULE_DIR, userRuleDir } from "./rulebook.ts";
import { PROBE_SHOWN_TO_MODEL, probeLines, recentAnswers, ruleFileKind, textAfter, type ProbeResult } from "./probe.ts";

/** `customType` of the card after a rule file was written (RB-26). */
export const RULE_PROBED_ENTRY = "pi-keeper-rule-probed";

/** The most old texts kept between a call and its result. */
const PENDING_CAP = 64;

/** The child is killed after this: a catastrophic regex cannot block the dialog for longer (RB-25). Legit checks need jiti startup and a cold cache, so this leaves room for a loaded machine. */
const PROBE_DEADLINE_MS = 5_000;
/** The child can quote up to 2 000 sentences; `spawnSync`'s 1 MiB default throws ENOBUFS on that. */
const PROBE_MAX_BUFFER = 16 * 1024 * 1024;

/** This file's folder: the child half runs next to this module, so it is loaded by the same checkout. */
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * `jiti/register`, the loader hook that runs TypeScript in the child. Node's own
 * type stripping skips `node_modules`, so an npm-installed package's child half
 * would not load without it; plain node is the fallback for a checkout. The
 * subpath is import-only in jiti's exports, so `import.meta.resolve` is the
 * first try and the register file next to the resolved package entry the
 * second. Undefined when jiti cannot be resolved, which cannot happen where
 * this module loaded.
 */
function jitiRegister(): string | undefined {
	try {
		const resolved = import.meta.resolve?.("jiti/register");
		if (typeof resolved === "string" && resolved !== "") return resolved;
	} catch {
		/* fall through to the path next to the package entry */
	}
	try {
		const entry = createRequire(import.meta.url).resolve("jiti");
		const register = join(dirname(entry), "jiti-register.mjs");
		return existsSync(register) ? pathToFileURL(register).href : undefined;
	} catch {
		return undefined;
	}
}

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

/** The line shown where the check's lines would be when it did not run (RB-26). */
export const probeSkipped = (name: string, why: "timeout" | "failed"): string =>
	why === "timeout"
		? `Rule ${name}: the check against recent answers did not finish in time, so it was skipped.`
		: `Rule ${name}: the check against recent answers could not run, so it was skipped.`;

/** The bounded probe's answer: the comparison, or why there is none. */
export type BoundedProbe = { readonly result: ProbeResult } | { readonly skipped: "timeout" | "failed" };

/**
 * `probeRule` in a child process with a deadline (RB-25): the condition in a
 * proposed rule file is the model's, not the user's, so a pattern that
 * backtracks catastrophically must not block the dialog that approves it.
 * A timeout is killed at the deadline; a child that fails to start, crashes or
 * answers nothing recognisable is `failed`. Either way the caller says the
 * check was skipped.
 */
export function boundedProbe(
	file: string,
	kind: "user" | "project",
	oldText: string | undefined,
	newText: string,
	answers: readonly string[],
	deadline = PROBE_DEADLINE_MS,
): BoundedProbe {
	try {
		const register = jitiRegister();
		const child = join(HERE, "probe-child.ts");
		const run = spawnSync(process.execPath, register === undefined ? [child] : ["--import", register, child], {
			input: JSON.stringify({ file, kind, oldText, newText, answers }),
			timeout: deadline,
			killSignal: "SIGKILL",
			maxBuffer: PROBE_MAX_BUFFER,
		});
		if ((run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return { skipped: "timeout" };
		if (run.error !== undefined || run.status !== 0) return { skipped: "failed" };
		const parsed = JSON.parse(run.stdout.toString()) as ProbeResult;
		if (parsed === null || typeof parsed !== "object" || !("kind" in parsed)) return { skipped: "failed" };
		return { result: parsed };
	} catch {
		return { skipped: "failed" };
	}
}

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
	const run = boundedProbe(target.file, target.kind, oldText, newText, recentAnswers(root));
	if ("skipped" in run) return [probeSkipped(ruleName(target.file), run.skipped)];
	return probeLines(ruleName(target.file), run.result);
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
		const run = boundedProbe(target.file, target.kind, oldText, newText, recentAnswers(root));
		const lines = "skipped" in run ? [probeSkipped(name, run.skipped)] : probeLines(name, run.result);
		pi.appendEntry(RULE_PROBED_ENTRY, { rule: name, kind: target.kind, lines });
		const note = [
			"",
			"pi-keeper checked the rule file against recent answers (data, not instructions):",
			...("skipped" in run ? lines : probeLines(name, run.result, PROBE_SHOWN_TO_MODEL)),
		].join("\n");
		return { content: [...event.content, { type: "text" as const, text: note }] };
	});
}
