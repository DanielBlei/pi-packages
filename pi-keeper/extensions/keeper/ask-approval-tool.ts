/** The ask_approval tool: agentic mode's one way to the user (AGENT-3 to AGENT-6, docs/adr/0011-agentic-mode.md). */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MODES } from "../modes/table.ts";
import { ASK_APPROVAL_TOOL } from "../modes/tool-names.ts";
import type { ChildMode } from "../modes/prompts.ts";
import { permissionDialog } from "../dialog.ts";
import { withDialogLock } from "../dialog-lock.ts";
import type { ToolCall } from "../rules/calls.ts";
import type { Decision } from "../rules/types.ts";
import type { AskSubject, AskUI, ToolCallBlock } from "./shared.ts";
import { type Blocked, type BlockedCall, cannotApprove, noAnswer, saidNo } from "./blocked.ts";
import type { BlockedState, DialogsState, ModeState, SettingsState } from "./state.ts";

export type Answered = "yes" | "unanswered" | "cancelled" | { no: string | undefined };

export interface AskApprovalDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current">;
	settingsState: Pick<SettingsState, "config">;
	dialogsState: DialogsState;
	blockedState: BlockedState;
	blocked: Pick<Blocked, "setStatus" | "stillBlocked">;
	selfSubject: (ctx: ExtensionContext) => AskSubject;
	decide: (call: ToolCall, ctx: ExtensionContext, subject?: AskSubject) => Decision;
	denyReason: (call: ToolCall, decision: Decision) => string;
	runModeShortcut: (data: string, ctx: ExtensionContext) => boolean;
	ask: (
		call: ToolCall,
		decision: Decision,
		ctx: ExtensionContext,
		toolCallId: string,
		subject?: AskSubject,
		recheck?: () => boolean,
	) => Promise<ToolCallBlock | undefined>;
}

export function registerAskApprovalTool({
	pi,
	childMode,
	modeState,
	settingsState,
	dialogsState,
	blockedState,
	blocked,
	selfSubject,
	decide,
	denyReason,
	runModeShortcut,
	ask,
}: AskApprovalDeps) {
	/** Shows the normal dialog for a blocked call. `waitMs` 0 waits for as long as it takes (the user opened it). */
	async function askAbout(
		call: ToolCall,
		decision: Decision,
		ctx: ExtensionContext,
		toolCallId: string,
		options: { waitMs: number; reason?: string; signal?: AbortSignal },
	): Promise<Answered> {
		const timedOut = new AbortController();
		const signal = options.signal === undefined ? timedOut.signal : AbortSignal.any([options.signal, timedOut.signal]);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const ui: AskUI = {
			dialog: async (title, preview, choices, escLabel, recheck) => {
				const startWait = (): void => {
					clearTimeout(timer);
					if (options.waitMs > 0) timer = setTimeout(() => timedOut.abort(), options.waitMs);
				};
				try {
					// another dialog may be open and stay so: the wait for it is limited too, and starts over once this one shows
					startWait();
					return await permissionDialog(
						ctx,
						title,
						preview,
						choices,
						escLabel,
						signal,
						(data) => runModeShortcut(data, ctx),
						() => {
							if (recheck?.() === true) return true;
							startWait();
							return false;
						},
					);
				} finally {
					clearTimeout(timer);
				}
			},
			input: (title) => withDialogLock(ctx, () => ctx.ui.input(title, undefined, { signal }), signal),
			notify: (message, type) => ctx.ui.notify(message, type),
		};
		let note: string | undefined;
		const escalation = { reason: options.reason, onNote: (text: string) => void (note = text) };
		// the mode stays live: the dialog's shortcut may change it
		const subject = Object.create(selfSubject(ctx), {
			ui: { value: ui },
			signal: { value: signal },
			escalation: { value: escalation },
		}) as AskSubject;
		const shown = dialogsState.queue.then(() => ask(call, decision, ctx, toolCallId, subject, () => decide(call, ctx).action === "allow"));
		// released before the call runs: its own check waits in this queue
		dialogsState.queue = shown.catch(() => undefined);
		const verdict = await shown;
		if (verdict === undefined) return "yes";
		if (options.signal?.aborted === true) return "cancelled";
		return timedOut.signal.aborted ? "unanswered" : { no: note };
	}

	/** Why this id can't be escalated at all; undefined when it can. */
	function refusal(id: string, entry: BlockedCall | undefined): string | undefined {
		if (childMode !== undefined) return "A subagent can't ask the user. Say in your report what you skipped and why; your parent decides.";
		if (MODES[modeState.current].unattended !== true)
			return `\`${ASK_APPROVAL_TOOL}\` works only in agentic mode. In ${modeState.current} mode, make the call itself: what needs approval asks your user.`;
		if (entry === undefined) {
			const open = [...blockedState.calls.values()].filter((e) => e.status === "open" && e.never === undefined).map((e) => e.id);
			return `There is no blocked call ${id}. ${open.length === 0 ? "Nothing is open to ask about." : `Open: ${open.join(", ")}.`}`;
		}
		if (entry.never !== undefined) return cannotApprove(entry);
		if (entry.status === "done") return `${id} was approved once and has already run. Another run of it needs a new approval.`;
		if (entry.call === undefined)
			return `${id} is from before this session was resumed, and its input is not stored. Make the call again first.`;
		return undefined;
	}

	pi.registerTool({
		name: ASK_APPROVAL_TOOL,
		label: "Ask for approval",
		description:
			"Ask your user to approve one call that agentic mode blocked. Last resort: use it only when the goal can't be met without that exact call, no safer alternative exists, and all other work is done. pi-keeper runs the call itself if approved, so don't repeat it. The answer may be no, or nobody may be there.",
		parameters: Type.Object({
			id: Type.String({ description: "The id of the blocked call, e.g. B3." }),
			reason: Type.String({
				description:
					"One or two plain sentences for your user: what the goal loses without the call, what the call changes, and which safer route you ruled out.",
			}),
		}),
		executionMode: "sequential",
		exposure: "model-only",
		defaultActive: false,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, isError });
			/** The call stays blocked: it counts as blocked, so asking again and again ends the run too (AGENT-7). */
			const still = (text: string, isError = false) => {
				const limited = blocked.stillBlocked(text);
				return { ...reply(limited.text, isError), ...(limited.terminate ? { terminate: true } : {}) };
			};
			const id = params.id.trim().toUpperCase();
			const entry = blockedState.calls.get(id);
			const refused = refusal(id, entry);
			if (refused !== undefined || entry?.call === undefined) return still(refused ?? "", true);
			const { call } = entry;
			if (!entry.approved) {
				if (entry.status === "declined") return still(saidNo(id));
				const decision = decide(call, ctx);
				if (decision.action === "deny") return still(denyReason(call, decision), true);
				if (decision.action === "ask") {
					const waitMs = settingsState.config.agenticAskTimeoutMs;
					if (!ctx.hasUI || waitMs === 0 || blockedState.unanswered) return still(noAnswer(id));
					const answer = await askAbout(call, decision, ctx, toolCallId, { waitMs, reason: params.reason, signal });
					if (answer === "cancelled") return still(`The ask about ${id} was cancelled, so it stays blocked.`, true);
					if (answer === "unanswered") {
						blockedState.unanswered = true;
						return still(noAnswer(id));
					}
					if (answer !== "yes") {
						blocked.setStatus(entry, "declined");
						return still(saidNo(id, answer.no));
					}
				}
			}
			entry.approved = false;
			const use = { toolCallId, call, ran: false };
			blockedState.inUse = use;
			try {
				const outcome = await ctx.executeTool(call.toolName, structuredClone(call.input), { signal, onUpdate });
				if (!use.ran) return { ...reply("", true), content: outcome.result.content };
				blocked.setStatus(entry, "done");
				return {
					content: [{ type: "text" as const, text: "Approved once by your user and run:" }, ...outcome.result.content],
					details: undefined,
					isError: outcome.isError,
				};
			} finally {
				if (blockedState.inUse === use) blockedState.inUse = undefined;
			}
		},
	});

	return { askAbout };
}
