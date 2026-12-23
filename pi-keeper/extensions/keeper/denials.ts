/** What a denied call is told. */

import { type ExtensionContext, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ASK_APPROVAL_TOOL, EXIT_PLAN_TOOL } from "../modes/tool-names.ts";
import type { ChildMode } from "../modes/prompts.ts";
import { PRIVILEGE_REASON } from "../modes/table.ts";
import { childLaneName } from "../child-lane.ts";
import { type ToolCall, commandOf } from "../rules/calls.ts";
import type { Decision } from "../rules/types.ts";
import { findMatchingRule, RULES_FILE } from "../project-rules/parse.ts";
import { askDirFor } from "../ask-mailbox.ts";
import { askParent, parentCaps, parentListening, type AskParentOptions } from "../remote-relay.ts";
import { PARENT_SESSION_ENV } from "../session-grants.ts";
import { toolCallKey } from "../tool-grants.ts";
import { findUiRelay } from "../ui-relay.ts";
import { logChoice, targetOf } from "../telemetry.ts";
import { describe, NOT_IN_PLAN_MODE, type AskSubject, type ToolCallBlock } from "./shared.ts";
import { deny, unansweredClause } from "./pure.ts";
import type { ModeState, AsksState, ProjectRulesState, SettingsState } from "./state.ts";

export interface DenialsDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	relaySeams: Partial<Pick<AskParentOptions, "pollMs" | "timeoutMs" | "parentAlive">> | undefined;
	modeState: Pick<ModeState, "current" | "planFilePath">;
	asksState: Pick<AsksState, "parentAsks">;
	projectRulesState: Pick<ProjectRulesState, "state">;
	settingsState: Pick<SettingsState, "config">;
	/** The block text when the parent is in agentic mode, which denied the ask unseen; undefined otherwise. */
	blockedText: (call: ToolCall, decision: Decision, ctx: ExtensionContext) => { text: string; terminate: boolean } | undefined;
}

export function createDenials({
	pi,
	childMode,
	relaySeams,
	modeState,
	asksState,
	projectRulesState,
	settingsState,
	blockedText,
}: DenialsDeps) {
	function denyReason(call: ToolCall, decision: Decision): string {
		const description = describe(call);
		if (decision.rule?.match === "privilegedBash") return PRIVILEGE_REASON;
		if (decision.rule?.match === "bridgeInactive") {
			return `pi-keeper couldn't attach to subagent children; refusing to launch unchecked subagents (pi-subagents' required-extension registry is unavailable, or already taken for this session). "${description}" was blocked. Do the work yourself, or tell the user.`;
		}
		if (decision.rule?.match === "launchCwd") {
			return `Nothing was launched: a subagent started in ${decision.detail ?? "that directory"} is outside this session's project, so every call it makes would be denied. Start it in the project (leave \`cwd\` out, or name a directory of the project) and give the paths it needs in its task.`;
		}
		if (decision.rule?.match === "launchNested") {
			const what = decision.detail === undefined ? "part of the child's own work" : `(${decision.detail})`;
			// a shell command is denied for being dangerous; a write, because only the plan file may change
			const shell = decision.detail?.startsWith("bash: ") === true;
			if (modeState.current === "plan" && decision.rule.action === "deny") {
				return shell
					? `Plan mode is active: the workflow child's own command ${what} is dangerous and is never run while planning. Put this step in the plan file (${modeState.planFilePath ?? "not created yet"}); do not retry it.`
					: `Plan mode is active: only the plan file (${modeState.planFilePath ?? "not created yet"}) can be changed, so the workflow child's own write ${what} is blocked. Put it in the plan instead; do not retry it.`;
			}
			return `"${description}" is blocked in ${modeState.current} mode: the workflow child's own step ${what} is not allowed here. Do not retry it; change the call or tell the user what you needed.`;
		}
		if (decision.rule?.match === "projectDeny") {
			const rule = findMatchingRule(projectRulesState.state?.permissions.deny ?? [], commandOf(call.input));
			return `"${description}" is blocked by the project rule ${rule?.text ?? "(deny)"} in ${RULES_FILE}. Do not retry it; tell the user if it is needed.`;
		}
		if (decision.rule?.match === "projectDenyTool") {
			return `"${description}" is blocked by a project rule in ${RULES_FILE} (${toolCallKey(call.toolName, call.input)?.key ?? "deny"}). Do not retry it; tell the user if it is needed.`;
		}
		if (call.toolName === EXIT_PLAN_TOOL) {
			return childMode !== undefined
				? `${EXIT_PLAN_TOOL} is not available to a subagent: the parent session owns the plan. Put your findings in your final report.`
				: NOT_IN_PLAN_MODE;
		}
		if (call.toolName === ASK_APPROVAL_TOOL && childMode === undefined && modeState.current === "default")
			return `\`${ASK_APPROVAL_TOOL}\` works only in agentic mode. Make the call itself: what needs approval asks your user.`;
		if (childMode !== undefined) {
			if (decision.rule?.match === "dangerousBash") {
				return `"${description}" is a dangerous command: it is never run in your lane (${childLaneName(childMode, findUiRelay() !== undefined, asksState.parentAsks)}). Do not retry it and do not probe variants. Say what you needed and why in your report, or ask the parent with contact_supervisor (reason "need_decision") if it is available.`;
			}
			return `"${description}" is not allowed in your lane (${childLaneName(childMode, findUiRelay() !== undefined, asksState.parentAsks)}). Do not retry it and do not probe another tool or path. Say what you needed and why in your report, or ask the parent with contact_supervisor (reason "need_decision") if it is available.`;
		}
		if (modeState.current === "plan" && decision.rule?.match === "dangerousBash") {
			return `Plan mode is active: "${description}" is dangerous and is never run while planning. Put this step in the plan file (${modeState.planFilePath ?? "not created yet"}); do not retry it.`;
		}
		if (modeState.current === "plan") {
			// a step the plan can carry out later: edits, writes, shell. Any other tool is just unavailable while planning
			if (call.toolName === "edit" || call.toolName === "write" || call.toolName === "bash" || call.toolName === "powershell") {
				return `Plan mode is active: only the plan file (${modeState.planFilePath ?? "not created yet"}) can be changed. "${description}" was blocked; add it to the plan instead and do not retry it.`;
			}
			return `Plan mode is active: the \`${call.toolName}\` tool is not available while planning. Do not retry it; carry on with reading, searching and read-only commands, or tell the user what you could not look up.`;
		}
		return `"${description}" is not allowed in ${modeState.current} mode. Do not retry it; use another approach, or tell the user what you needed and why.`;
	}

	/**
	 * The deny text for a child whose ask cannot reach a user: the lane line, made specific to this call.
	 * `why` (a background ask that was sent to the parent but got no answer) is named in a clause.
	 * The lane name follows `parentAsks` like the lane line itself: a child whose asks do reach the
	 * parent's mailbox is a background child, and must not be told it has no relay (the ask was
	 * merely unanswered, so the next identical call may still be approved).
	 */
	function relaylessChildDeny(description: string, why?: string): string {
		const article = childMode === "auto" ? "an" : "a";
		const clause = why === undefined ? "" : ` (${why})`;
		if (childMode === "plan") {
			return `"${description}" is denied${clause}: you are ${article} ${childLaneName("plan", false, asksState.parentAsks)}, and non-read-only commands, first reads outside the working directory and secrets are denied for every path — do not retry it or probe another tool or path. Put it in your report, or ask the parent with contact_supervisor (reason "need_decision") if it is available.`;
		}
		if (childMode === "default") {
			const stage = why === undefined ? "; stage it in the scratch dir instead" : "";
			return `"${description}" is denied${clause}: you are ${article} ${childLaneName("default", false, asksState.parentAsks)}, and every mutation is denied for every path — do not retry it or probe another tool or path${stage}. Put it in your report, or ask the parent with contact_supervisor (reason "need_decision") if it is available.`;
		}
		return `"${description}" is denied${clause}: you are ${article} ${childLaneName("auto", false, asksState.parentAsks)}, and dangerous commands, secrets, protected and outside paths are denied fail-closed — do not retry it or probe variants. Put it in your report, or ask the parent with contact_supervisor (reason "need_decision") if it is available.`;
	}

	/**
	 * A background child's ask: file it in the parent session's mailbox and wait for the user's answer
	 * there (remote-relay.ts). Approval proceeds as any approved ask; the parent has applied any grant,
	 * which this child sees through sharedRules(). A decline denies this call only (no rejectedThisRun:
	 * the child carries on), the parent's rules deny with the usual text, and an ask nobody answered
	 * falls back to the relay-less deny.
	 */
	async function askTheParent(
		call: ToolCall,
		decision: Decision,
		ctx: ExtensionContext,
		toolCallId: string,
		subject: AskSubject,
	): Promise<ToolCallBlock | undefined> {
		const description = describe(call);
		const started = Date.now();
		const result = await askParent(
			{ toolName: call.toolName, input: call.input as Record<string, unknown> },
			{
				dir: askDirFor(getAgentDir(), process.env[PARENT_SESSION_ENV] ?? ""),
				childMode: childMode as ChildMode,
				cwd: subject.cwd,
				// only a parent whose heartbeat advertises the field: an older one's strict parser would drop the request unread
				...(subject.scratchDir !== undefined && parentCaps(getAgentDir()).includes("scratchDir") ? { scratchDir: subject.scratchDir } : {}),
				label: ctx.sessionManager.getSessionName?.() ?? `subagent ${process.pid}`,
				signal: ctx.signal,
				timeoutMs: settingsState.config.backgroundAskTimeoutMs,
				parentAlive: () => parentListening(getAgentDir()),
				...relaySeams,
			},
		);
		const answer = result.reason === undefined ? result.decision : `${result.decision}/${result.reason}`;
		logChoice(pi, {
			toolCallId,
			tool: call.toolName,
			mode: subject.mode,
			target: targetOf(call),
			matcher: decision.rule?.match ?? null,
			options: { primary: [], secondary: [] },
			choice: answer,
			outcome: "parent-ask",
			waitMs: Date.now() - started,
			via: "background",
		});
		if (result.decision === "allow") return undefined;
		if (result.decision === "deny" && result.reason === "user") {
			return deny(
				`The user declined "${description}". Continue without it: do not retry it or probe another tool or path, and say in your final report what you skipped.`,
			);
		}
		if (result.decision === "deny" && result.reason === "rules") {
			const blocked = blockedText(call, decision, ctx);
			return blocked === undefined ? deny(denyReason(call, decision)) : deny(blocked.text, blocked.terminate);
		}
		return deny(relaylessChildDeny(description, unansweredClause(result)));
	}

	function rejectionReason(description: string, child = childMode !== undefined): string {
		// a child has no user to wait for: it carries on and reports instead
		if (child) {
			return `The user rejected "${description}". Do not retry it; say in your final report what you needed and why.`;
		}
		return `The user rejected "${description}". Stop and wait for the user's instructions.`;
	}

	return { denyReason, relaylessChildDeny, askTheParent, rejectionReason };
}
