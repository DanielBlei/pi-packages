import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildMode } from "../modes/prompts.ts";
import { MODE_NAMES, MODES } from "../modes/table.ts";
import { parseMode } from "./shared.ts";
import type { ModeState, AsksState } from "./state.ts";
import type { ModeName } from "../modes/table.ts";

export interface ModeCommandsDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current">;
	asksState: Pick<AsksState, "ctx" | "server">;
	switchMode: (mode: ModeName, ctx: ExtensionContext, options?: { announce?: boolean }) => void;
	selectMode: (ctx: ExtensionContext) => Promise<void>;
	showPlan: (ctx: ExtensionContext) => void;
	openPlan: (ctx: ExtensionContext) => Promise<void>;
	reviewNow: (ctx: ExtensionContext) => Promise<void>;
}

export function registerModeCommands({
	pi,
	childMode,
	modeState,
	asksState,
	switchMode,
	selectMode,
	showPlan,
	openPlan,
	reviewNow,
}: ModeCommandsDeps) {
	pi.registerCommand("mode", {
		description: "Pick or switch pi-keeper mode (default | auto | agentic | plan)",
		getArgumentCompletions: (prefix) => {
			const items = MODE_NAMES.filter((m) => m.startsWith(prefix.trim())).map((m) => ({ value: m, label: m, description: MODES[m].badge }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const target = args.trim();
			if (target === "") return selectMode(ctx);
			const mode = parseMode(target);
			if (mode === undefined) {
				ctx.ui.notify(`Unknown mode: ${target}. Valid: ${MODE_NAMES.join(", ")}`, "error");
				return;
			}
			switchMode(mode, ctx);
		},
	});

	if (childMode === undefined) {
		pi.registerCommand("approvals", {
			description: "Open the permission asks that background subagents are waiting on",
			handler: async (_args, ctx) => {
				asksState.ctx = ctx;
				asksState.server?.tick(); // pick up what arrived since the last poll
				if ((asksState.server?.openNow() ?? 0) === 0) ctx.ui.notify("No background approvals waiting.", "info");
			},
		});
	}

	pi.registerCommand("plan", {
		description:
			"Switch to plan mode, or show the plan when already planning; /plan <prompt> also sends the prompt; /plan open edits the plan file; /plan review asks for your approval of the plan",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (childMode !== undefined) {
				switchMode("plan", ctx); // tells the user the child's mode is fixed
				return;
			}
			if (text === "open") return openPlan(ctx);
			if (text === "review" && modeState.current === "plan") return reviewNow(ctx);
			if (text === "" && modeState.current === "plan") return showPlan(ctx);
			switchMode("plan", ctx);
			// busy agent: queue as a follow-up instead of failing
			if (text !== "") pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		},
	});
}
