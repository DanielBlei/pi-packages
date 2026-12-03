/** Judges a tool call. */

import type { ToolCallEvent, ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CHILD_PROTOCOL_TOOLS } from "../modes/tool-names.ts";
import { LOCKABLE_TOOLS, lockApprovedInput } from "../rules/evaluate.ts";
import { type ToolCall, commandOf } from "../rules/calls.ts";
import type { Decision } from "../rules/types.ts";
import { logDecision, logChoice, targetOf } from "../telemetry.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { type ToolCallBlock, describe } from "./shared.ts";
import { deny, rewritableBashInput } from "./pure.ts";
import type { CrossSessionState, ModeState, DialogsState, RunState } from "./state.ts";
import type { AskSubject } from "./shared.ts";

export interface JudgeDeps {
	crossSession: Pick<CrossSessionState, "rewriter">;
	pi: ExtensionAPI;
	modeState: Pick<ModeState, "current">;
	dialogsState: DialogsState;
	runState: Pick<RunState, "rejectedThisRun">;
	decide: (call: ToolCall, ctx: ExtensionContext, subject?: AskSubject) => Decision;
	cwdProblem: (ctx: ExtensionContext) => string | undefined;
	noteCall: (toolCallId: string, note: string) => void;
	allowNote: (call: ToolCall, decision: Decision, ctx: ExtensionContext) => string | undefined;
	denyReason: (call: ToolCall, decision: Decision) => string;
	rejectionReason: (description: string, child?: boolean) => string;
	ask: (
		call: ToolCall,
		decision: Decision,
		ctx: ExtensionContext,
		toolCallId: string,
		subject?: AskSubject,
		recheck?: () => boolean,
	) => Promise<ToolCallBlock | undefined>;
}

export function createJudge({
	crossSession,
	pi,
	modeState,
	dialogsState,
	runState,
	decide,
	cwdProblem,
	noteCall,
	allowNote,
	denyReason,
	rejectionReason,
	ask,
}: JudgeDeps) {
	const judgeToolCall = async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallBlock | undefined> => {
		const call: ToolCall = { toolName: event.toolName, input: event.input };
		const decideAt = performance.now();
		const decided = decide(call, ctx);
		// a child launched outside its parent's project: only the escalation channel and its report
		const locked = cwdProblem(ctx);
		// the escalation channel is matched by name: auto mode allows it by fallback, with no childSession rule
		const escapeHatch = CHILD_PROTOCOL_TOOLS.includes(call.toolName) || decided.rule?.match === "subagentArtifact";
		const lockedOut = locked !== undefined && !(decided.action === "allow" && escapeHatch);
		const decision: Decision = lockedOut
			? { action: "deny", rule: { tools: [call.toolName], match: "childCwdLocked", action: "deny" } }
			: decided;
		logDecision(pi, "decide", event.toolCallId, call, modeState.current, decision, performance.now() - decideAt);
		if (lockedOut) {
			return deny(
				`"${describe(call)}" is denied: you are locked — ${locked}. Do not retry it or probe another tool or path. Report this, and ask the parent to relaunch you inside its project (contact_supervisor, reason "need_decision", if it is available).`,
			);
		}
		if (decision.action === "allow") {
			const note = allowNote(call, decision, ctx);
			if (note !== undefined) noteCall(event.toolCallId, note);
			return;
		}
		if (decision.action === "deny") {
			if (ctx.hasUI) ctx.ui.notify(sanitizeForTerminal(`Blocked in ${modeState.current}: ${describe(call)}`), "warning");
			return deny(denyReason(call, decision), decision.rule?.match === "privilegedBash");
		}

		// Serialize dialogs; re-decide after waiting (an earlier answer may
		// have switched mode or remembered a command).
		const run = dialogsState.queue.then(async () => {
			const redecideAt = performance.now();
			const current = decide(call, ctx);
			const redecideMs = performance.now() - redecideAt;
			if (current.action !== decision.action || current.rule?.match !== decision.rule?.match) {
				logDecision(pi, "redecide", event.toolCallId, call, modeState.current, current, redecideMs);
			}
			if (current.action === "allow") {
				const note = allowNote(call, current, ctx);
				if (note !== undefined) noteCall(event.toolCallId, note);
				return undefined;
			}
			if (current.action === "deny") return deny(denyReason(call, current), current.rule?.match === "privilegedBash");
			// No stops the turn: parallel calls queued behind it get no dialog
			if (runState.rejectedThisRun) {
				logChoice(pi, {
					toolCallId: event.toolCallId,
					tool: call.toolName,
					mode: modeState.current,
					target: targetOf(call),
					matcher: current.rule?.match ?? null,
					options: { primary: [], secondary: [] },
					choice: null,
					outcome: "auto-reject",
					waitMs: 0,
				});
				return deny(rejectionReason(describe(call)), true);
			}
			// rtk rewrite runs concurrently with the dialog, so it adds no
			// latency; it is applied only after approval. The rules and the
			// dialog itself saw the original command — what the user approved.
			const rewrite =
				crossSession.rewriter !== null && call.toolName === "bash" && rewritableBashInput(event.input)
					? crossSession.rewriter.rewrite(commandOf(call.input), ctx.signal).catch(() => null)
					: null;
			// Inside the dialog lock, a parallel call (a child's, relayed here) may have just been granted
			// for this session or project: judge again, and skip the dialog when it is now allowed.
			const recheck = (): boolean => {
				const again = decide(call, ctx);
				if (again.action !== "allow") return false;
				logDecision(pi, "redecide", event.toolCallId, call, modeState.current, again);
				return true;
			};
			const verdict = await ask(call, current, ctx, event.toolCallId, undefined, recheck);
			// What the user approved is what runs: later tool_call handlers
			// (other extensions) can't change it any more. rtk is a trusted
			// optimizer (rtk ls is within approving ls), so this package
			// itself applies its rewrite before locking — no other extension
			// gets that allowance, and the lock stays absolute afterwards.
			if (verdict === undefined && call.toolName === "bash") noteCall(event.toolCallId, "approved");
			if (verdict === undefined && LOCKABLE_TOOLS.has(call.toolName)) {
				// Description of what the user approved (captured before the
				// rewrite, since call.input and event.input are the same object)
				const approvedDescription = describe(call);
				if (rewrite !== null) {
					const rewritten = await rewrite;
					if (rewritten !== null && rewritten !== commandOf(call.input)) {
						(event.input as { command?: unknown }).command = rewritten;
					}
				}
				lockApprovedInput(event.input, approvedDescription);
			}
			return verdict;
		});
		dialogsState.queue = run.catch(() => undefined);
		return run;
	};

	return { judgeToolCall };
}
