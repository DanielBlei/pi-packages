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
import type { Blocked } from "./blocked.ts";
import type { PathContext } from "../bash/scan.ts";

/** Denials that agentic mode lists with an id, although no approval can lift them. */
const ESCALATION_CANT_HELP: ReadonlySet<string> = new Set(["privilegedBash", "projectDeny", "projectDenyTool"]);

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
	blocked: Pick<Blocked, "unattended" | "block" | "takeApproval" | "countCall" | "withLimit">;
	/** A background child whose asks go to its parent: the parent blocks and lists them (remote-asks.ts). */
	asksByMail: () => boolean;
	pathContext: (ctx: ExtensionContext) => PathContext;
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
	blocked,
	asksByMail,
	pathContext,
	ask,
}: JudgeDeps) {
	/** Agentic: blocks and lists a call instead of asking about it (AGENT-1, AGENT-5). */
	function blockCall(event: ToolCallEvent, call: ToolCall, decision: Decision, ctx: ExtensionContext): ToolCallBlock {
		logChoice(pi, {
			toolCallId: event.toolCallId,
			tool: call.toolName,
			mode: modeState.current,
			target: targetOf(call),
			matcher: decision.rule?.match ?? null,
			options: { primary: [], secondary: [] },
			choice: null,
			outcome: "blocked",
			waitMs: 0,
		});
		const { text, terminate } = blocked.withLimit(blocked.block(call, decision, pathContext(ctx), ctx));
		return deny(text, terminate);
	}

	/**
	 * rtk's version of an approved bash command, looked up while the dialog is open, so it adds no latency; it is
	 * applied only after approval. The rules and the dialog saw the original command: what the user approved.
	 */
	function rewriteOf(event: ToolCallEvent, call: ToolCall, ctx: ExtensionContext): Promise<string | null> | null {
		return crossSession.rewriter !== null && call.toolName === "bash" && rewritableBashInput(event.input)
			? crossSession.rewriter.rewrite(commandOf(call.input), ctx.signal).catch(() => null)
			: null;
	}

	/**
	 * What the user approved is what runs: the input is locked against later tool_call handlers. The only change
	 * allowed is this package's own rtk rewrite, applied before the lock (ADR 0007).
	 */
	async function lockIn(event: ToolCallEvent, call: ToolCall, rewrite: Promise<string | null> | null): Promise<void> {
		if (call.toolName === "bash") noteCall(event.toolCallId, "approved");
		if (!LOCKABLE_TOOLS.has(call.toolName)) return;
		// captured before the rewrite: call.input and event.input are the same object
		const approvedDescription = describe(call);
		const rewritten = rewrite === null ? null : await rewrite;
		if (rewritten !== null && rewritten !== commandOf(call.input)) (event.input as { command?: unknown }).command = rewritten;
		lockApprovedInput(event.input, approvedDescription);
	}

	/** A denial with its own text. In agentic mode it counts towards the blocks in a row like any other (AGENT-7). */
	function refuse(text: string, ends = false): ToolCallBlock {
		if (!blocked.unattended()) return deny(text, ends);
		const limited = blocked.withLimit(text);
		return deny(limited.text, ends || limited.terminate);
	}

	const judgeToolCall = async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallBlock | undefined> => {
		const verdict = await judge(event, ctx);
		// what a tool calls while it runs is part of that call
		if (event.parentToolCallId === undefined) blocked.countCall(verdict !== undefined);
		return verdict;
	};

	/** Decide; for an ask, wait for the dialog queue, decide again, ask, then rewrite (rtk) and lock the approved input. */
	const judge = async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallBlock | undefined> => {
		const call: ToolCall = { toolName: event.toolName, input: event.input };
		const decideAt = performance.now();
		const decided = decide(call, ctx);
		// a child launched outside its parent's project: only the escalation channel and its report
		const locked = cwdProblem(ctx);
		// the escalation channel is matched by name: auto mode allows it by fallback, with no childSession rule
		const escapeHatch = CHILD_PROTOCOL_TOOLS.includes(call.toolName) || decided.rule?.match === "subagentArtifact";
		const lockedOut = locked !== undefined && !(decided.action === "allow" && escapeHatch);
		const approval = blocked.takeApproval(call, event.parentToolCallId);
		const decision: Decision = lockedOut
			? { action: "deny", rule: { tools: [call.toolName], match: "childCwdLocked", action: "deny" } }
			: decided;
		logDecision(pi, "decide", event.toolCallId, call, modeState.current, decision, performance.now() - decideAt);
		if (lockedOut) {
			return refuse(
				`"${describe(call)}" is denied: you are locked — ${locked}. Do not retry it or probe another tool or path. Report this, and ask the parent to relaunch you inside its project (contact_supervisor, reason "need_decision", if it is available).`,
			);
		}
		// a rule that denies the call by now beats the approval
		if (approval !== undefined && decision.action !== "deny") {
			approval.ran = true;
			await lockIn(event, call, rewriteOf(event, call, ctx));
			return;
		}
		if (decision.action === "allow") {
			const note = allowNote(call, decision, ctx);
			if (note !== undefined) noteCall(event.toolCallId, note);
			return;
		}
		const unattended = (): boolean => blocked.unattended() && !asksByMail();
		if (decision.action === "deny") {
			if (blocked.unattended() && ESCALATION_CANT_HELP.has(decision.rule?.match ?? "")) return blockCall(event, call, decision, ctx);
			if (ctx.hasUI) ctx.ui.notify(sanitizeForTerminal(`Blocked in ${modeState.current}: ${describe(call)}`), "warning");
			return refuse(denyReason(call, decision), decision.rule?.match === "privilegedBash");
		}

		if (unattended()) return blockCall(event, call, decision, ctx);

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
			if (current.action === "deny") return refuse(denyReason(call, current), current.rule?.match === "privilegedBash");
			// the mode was switched while this call waited
			if (unattended()) return blockCall(event, call, current, ctx);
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
			const rewrite = rewriteOf(event, call, ctx);
			// Inside the dialog lock, a parallel call (a child's, relayed here) may have just been granted
			// for this session or project: judge again, and skip the dialog when it is now allowed.
			const recheck = (): boolean => {
				const again = decide(call, ctx);
				if (again.action !== "allow") return false;
				logDecision(pi, "redecide", event.toolCallId, call, modeState.current, again);
				return true;
			};
			const verdict = await ask(call, current, ctx, event.toolCallId, undefined, recheck);
			if (verdict === undefined) await lockIn(event, call, rewrite);
			return verdict;
		});
		dialogsState.queue = run.catch(() => undefined);
		return run;
	};

	return { judgeToolCall };
}
