/** Notes on calls: why they ran, and what running ones may write. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { programOf } from "../rules/evaluate.ts";
import { coveringPatterns, patternString } from "../rules/why.ts";
import { type ToolCall, verbatimKey, commandOf, pathOf } from "../rules/calls.ts";
import type { Decision, EvalContext } from "../rules/types.ts";
import { scratchOf, realpathLoose } from "../bash/paths.ts";
import { type CoverSource, isReadOnlyCommand } from "../bash/verdict.ts";
import type { PathContext } from "../bash/scan.ts";
import { newTempEntries } from "../bash/write-judge.ts";
import type { ProjectPermissions } from "../project-rules/parse.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { MAX_CALL_NOTES, type AskSubject } from "./shared.ts";
import type { GrantedState, RunState, CallsState } from "./state.ts";
import type { ProjectState } from "./shared.ts";
import type { SessionGitRules } from "../session-grants.ts";

export interface CallsDeps {
	grantState: Pick<GrantedState, "grants">;
	runState: Pick<RunState, "commandGrant">;
	callsState: CallsState;
	selfSubject: (ctx: ExtensionContext) => AskSubject;
	pathContext: (ctx: ExtensionContext, subject?: AskSubject, project?: ProjectPermissions) => PathContext;
	evalContext: (ctx: ExtensionContext, subject?: AskSubject) => EvalContext;
	syncProject: (ctx: { cwd: string }) => ProjectState;
	sharedRules: () => SessionGitRules | undefined;
	syncGrants: () => void;
	grantPatterns: () => { prefixes: string[][]; exact: string[][] };
}

export function createCalls({
	grantState,
	runState,
	callsState,
	selfSubject,
	pathContext,
	evalContext,
	syncProject,
	sharedRules,
	syncGrants,
	grantPatterns,
}: CallsDeps) {
	function noteCall(toolCallId: string, note: string): void {
		callsState.callNotes.set(toolCallId, note);
		if (callsState.callNotes.size > MAX_CALL_NOTES) callsState.callNotes.delete(callsState.callNotes.keys().next().value as string);
	}

	/** Rule sources that count as approval in the Why breakdown and the tool-row badge (project allow rules and command grants apply in default mode only). */
	function coverSources(ctx: ExtensionContext, subject: AskSubject = selfSubject(ctx)): Array<CoverSource & { badge: string }> {
		const label = "allowed for this session";
		const shared = subject.remote === undefined ? sharedRules() : undefined;
		const sources: Array<CoverSource & { badge: string }> = [
			{
				label,
				badge: label,
				prefixes: shared === undefined ? grantState.grants.prefixes : [...grantState.grants.prefixes, ...shared.prefixes],
				exact: shared === undefined ? grantState.grants.exact : [...grantState.grants.exact, ...shared.exact],
			},
		];
		if (subject.mode === "default") {
			const { allow } = syncProject(subject).permissions;
			sources.push({ label: "allowed in this project", badge: "allowed by project rule", prefixes: allow.prefixes, exact: allow.exact });
			if (runState.commandGrant !== undefined && subject.remote === undefined) {
				const granted = grantPatterns();
				const named = `allowed by /${runState.commandGrant.name}`;
				sources.push({ label: named, badge: named, ...granted });
			}
		}
		return sources;
	}

	/** Why a bash call ran without a dialog, from the rule that allowed it: `allowed by project rule: git commit *`. Read-only calls get none. */
	function allowNote(call: ToolCall, decision: Decision, ctx: ExtensionContext): string | undefined {
		if (call.toolName === "bash" && decision.rule?.match === "rememberedVerbatim") {
			// the session list and the project's BashExact entries share this matcher: say which one
			return grantState.grants.verbatim.includes(verbatimKey(commandOf(call.input)))
				? "allowed for this session: exact command"
				: "allowed by this project's exact-command rule";
		}
		if (call.toolName !== "bash" || (decision.rule?.match !== "rememberedBash" && decision.rule?.match !== "projectAllowBash"))
			return undefined;
		const sources = coverSources(ctx);
		const context = pathContext(ctx);
		const used = coveringPatterns(commandOf(call.input), sources, ctx.cwd, scratchOf(context), context.fetchHosts, context.gitRepos);
		const groups = sources
			.map((source) => ({ source, list: used.filter((u) => u.label === source.label) }))
			.filter((g) => g.list.length > 0);
		if (groups.length === 0) return undefined;
		return sanitizeForTerminal(
			groups.map((g) => `${g.source.badge}: ${g.list.map((u) => patternString(u.tokens, u.exact)).join(", ")}`).join(" \u00b7 "),
		);
	}

	/** Remember the temp entries an allowed call is about to create, so auto keeps writing there. */
	function rememberTempEntries(call: ToolCall, ctx: ExtensionContext, toolCallId: string): void {
		const path = call.toolName === "write" ? pathOf(call.input) : undefined;
		if (call.toolName !== "bash" && path === undefined) return;
		const paths = pathContext(ctx);
		// the expanded text names what a variable or an inline script writes
		const program = call.toolName === "bash" ? programOf(commandOf(call.input), paths, true) : undefined;
		const names = newTempEntries(program?.text, path, paths);
		if (names.length === 0) return;
		for (const name of names) grantState.grants.addTempEntry(name);
		callsState.creating.set(toolCallId, names);
		syncGrants();
	}

	function rememberRunning(call: ToolCall, ctx: ExtensionContext, toolCallId: string): void {
		const entry = runningEntry(call, ctx);
		if (entry.writes.length > 0 || entry.modules.length > 0) callsState.running.set(toolCallId, entry);
	}

	/** Where a call may write (undefined: anywhere) and which directories its analyzed python loads from. */
	function runningEntry(call: ToolCall, ctx: ExtensionContext): { writes: readonly (string | undefined)[]; modules: readonly string[] } {
		if (call.toolName === "write" || call.toolName === "edit")
			return { writes: [realpathLoose(resolve(ctx.cwd, pathOf(call.input)))], modules: [] };
		if (call.toolName !== "bash") return { writes: [], modules: [] };
		// the grants the call was judged under: without them its script would not be read
		const program = programOf(commandOf(call.input), evalContext(ctx));
		// without the scratch allowance: a write there counts
		return { writes: isReadOnlyCommand(program.text, ctx.cwd) ? [] : [undefined], modules: program.modules ?? [] };
	}

	/** Parallel calls are all judged before any of them runs: a write into what an analyzed script loads is not a free one. */
	function writesUnderRunningScript(call: ToolCall, ctx: ExtensionContext): boolean {
		const modules = [...callsState.running.values()].flatMap((entry) => entry.modules);
		if (modules.length === 0) return false;
		return runningEntry(call, ctx).writes.some((path) => path === undefined || modules.some((dir) => path.startsWith(`${dir}/`)));
	}

	return { noteCall, coverSources, allowNote, rememberTempEntries, rememberRunning, writesUnderRunningScript };
}
