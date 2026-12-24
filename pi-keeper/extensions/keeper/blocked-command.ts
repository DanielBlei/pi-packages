/** /blocked, and the row at the end of an agentic run (AGENT-8, docs/adr/0011-agentic-mode.md). */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { MODES } from "../modes/table.ts";
import { sanitizeForTerminal } from "../preview.ts";
import type { ToolCall } from "../rules/calls.ts";
import type { Decision } from "../rules/types.ts";
import type { registerAskApprovalTool } from "./ask-approval-tool.ts";
import { type Blocked, type BlockedCall, BLOCKED_ROW_ENTRY, resumeText } from "./blocked.ts";
import { userDialog } from "./pure.ts";
import type { BlockedState, ModeState } from "./state.ts";

export interface BlockedCommandDeps {
	pi: ExtensionAPI;
	modeState: Pick<ModeState, "current">;
	blockedState: BlockedState;
	blocked: Pick<Blocked, "setStatus" | "userIsHere">;
	decide: (call: ToolCall, ctx: ExtensionContext) => Decision;
	askAbout: ReturnType<typeof registerAskApprovalTool>["askAbout"];
}

const ROW_LINES = 8;
const oneLine = (text: string, limit: number): string => {
	const flat = text.replace(/\s+/g, " ").trim();
	return sanitizeForTerminal(flat.length > limit ? `${flat.slice(0, limit)}…` : flat);
};
const from = (subagent: string | undefined): string => (subagent === undefined ? "" : ` (subagent ${oneLine(subagent, 40)})`);

function labelOf(entry: BlockedCall): string {
	const state = entry.approved
		? " · approved"
		: entry.status === "declined"
			? " · you said no"
			: entry.never === undefined
				? ""
				: " · for you";
	return `${entry.id}${from(entry.subagent)} ${oneLine(entry.target, 100)} · ${oneLine(entry.why, 80)}${state}`;
}

export function registerBlockedCommand({ pi, modeState, blockedState, blocked, decide, askAbout }: BlockedCommandDeps) {
	pi.registerEntryRenderer<{ calls?: Array<{ id: string; target: string; subagent?: string }> }>(
		BLOCKED_ROW_ENTRY,
		(entry, _options, theme) => {
			const calls = entry.data?.calls;
			if (!Array.isArray(calls) || calls.length === 0) return undefined;
			const title = `${calls.length} ${calls.length === 1 ? "call was" : "calls were"} blocked in this run`;
			const more = calls.length > ROW_LINES ? [theme.fg("dim", `  +${calls.length - ROW_LINES} more`)] : [];
			return new Text(
				[
					`${theme.fg("error", MODES.agentic.icon)} ${title} ${theme.fg("dim", "· /blocked shows and approves them")}`,
					...calls.slice(0, ROW_LINES).map((call) => theme.fg("dim", `  ${call.id}${from(call.subagent)} ${oneLine(call.target, 120)}`)),
					...more,
				].join("\n"),
				1,
				0,
			);
		},
	);

	/** Opens the call's own dialog; true when the user approved it. */
	async function review(entry: BlockedCall, ctx: ExtensionContext): Promise<boolean> {
		const say = (text: string): false => {
			ctx.ui.notify(sanitizeForTerminal(text), "info");
			return false;
		};
		if (entry.never !== undefined) return say(`${entry.id} can't be approved: ${entry.never}.\n${entry.target}`);
		if (entry.call === undefined) {
			return say(
				`${entry.id} can't be approved: it is from an earlier session, and its input is not stored. Ask the model to make the call again.\n${entry.target}`,
			);
		}
		const decision = decide(entry.call, ctx);
		if (decision.action === "deny") return say(`${entry.id} can't be approved: a rule forbids it now.`);
		const answer = decision.action === "allow" ? "yes" : await askAbout(entry.call, decision, ctx, `blocked-${entry.id}`, { waitMs: 0 });
		if (typeof answer === "object") blocked.setStatus(entry, "declined");
		return answer === "yes";
	}

	pi.registerCommand("blocked", {
		description: "List the calls agentic mode blocked, approve them and let the model go on",
		handler: async (_args, ctx) => {
			blocked.userIsHere();
			const approved = new Set<string>();
			blockedState.listOpen = true;
			try {
				for (;;) {
					const entries = [...blockedState.calls.values()].filter((entry) => entry.status !== "done").reverse();
					if (entries.length === 0) {
						ctx.ui.notify("Nothing is blocked.", "info");
						return;
					}
					const labels = entries.map(labelOf);
					if (!ctx.hasUI || MODES[modeState.current].unattended !== true) {
						ctx.ui.notify(["Blocked calls (approve them in agentic mode):", ...labels].join("\n"), "info");
						return;
					}
					const picked = await userDialog(ctx, () =>
						ctx.ui.select(
							"Blocked calls (select one to answer it, Esc to close)",
							labels,
							ctx.signal === undefined ? undefined : { signal: ctx.signal },
						),
					);
					const entry = picked === undefined ? undefined : entries[labels.indexOf(picked)];
					if (entry === undefined) break;
					entry.approved = await review(entry, ctx);
					if (entry.approved) {
						blocked.setStatus(entry, "open");
						approved.add(entry.id);
					} else approved.delete(entry.id);
				}
			} finally {
				blockedState.listOpen = false;
			}
			// the dialog's shortcut may have left agentic mode, which drops the approvals
			const ids = [...approved].filter((id) => blockedState.calls.get(id)?.approved === true);
			if (ids.length === 0) {
				if (approved.size > 0) ctx.ui.notify("Agentic mode ended, so nothing was approved.", "warning");
				return;
			}
			pi.sendMessage(
				{ customType: "pi-keeper-blocked-approved", content: resumeText(ids), display: false },
				ctx.isIdle() ? { triggerTurn: true } : { triggerTurn: true, deliverAs: "steer" },
			);
		},
	});
}
