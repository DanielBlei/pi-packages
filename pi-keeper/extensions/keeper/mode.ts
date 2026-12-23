/** Switching modes and restoring them from the session. */

import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { BUILTIN_TOOLS_FLAG, BUILTIN_SEARCH_TOOLS } from "../modes/tool-names.ts";
import type { ChildMode } from "../modes/prompts.ts";
import { type ModeName, MODES, MANAGED_TOOLS, MODE_CHANGE_NOTICES, MODE_CYCLE } from "../modes/table.ts";
import { planFileLine } from "../prompt-blocks.ts";
import { isInsideDir } from "../project-rules/files.ts";
import { type KeeperState, STATE_ENTRY, makePlanFilePath, plansDir, parseMode } from "./shared.ts";
import { isModeShortcut } from "./pure.ts";
import type { ModeState, SettingsState } from "./state.ts";
import type { Delivery } from "../prompt-blocks.ts";

export interface ModesDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current" | "planFilePath" | "persisted" | "note">;
	settingsState: Pick<SettingsState, "config">;
	syncBridge: (ctx: ExtensionContext) => void;
	currentDelivery: (ctx: ExtensionContext) => Delivery | undefined;
	refreshStatus: (ctx: ExtensionContext) => void;
	syncWorkingMessage: (ctx: ExtensionContext, force?: boolean) => void;
	flashMode: (mode: ModeName, ctx: ExtensionContext) => void;
	switchNote: (previousMode: ModeName, mode: ModeName) => string;
	/** Children read the mode's "asks are blocked" with the grants. */
	syncGrants: () => void;
	/** Approvals and counts of blocked calls belong to the mode they were given in. */
	dropBlockedState: () => void;
}

export function createModes({
	pi,
	childMode,
	modeState,
	settingsState,
	syncBridge,
	currentDelivery,
	refreshStatus,
	syncWorkingMessage,
	flashMode,
	switchNote,
	syncGrants,
	dropBlockedState,
}: ModesDeps) {
	function persistState(): void {
		const state: KeeperState = { mode: modeState.current, planFilePath: modeState.planFilePath };
		const serialized = JSON.stringify(state);
		if (serialized === modeState.persisted) return;
		pi.appendEntry(STATE_ENTRY, state);
		modeState.persisted = serialized;
	}

	function applyMode(mode: ModeName, ctx: ExtensionContext, options: { announce: boolean }): void {
		const previousMode = modeState.current;
		modeState.current = mode;
		// A child's mode is fixed: no tool swap, plan file, status, state entry or announcement
		if (childMode !== undefined) return;
		const definition = MODES[mode];

		// One plan file per session, created on first entry into plan mode
		// and kept afterwards (execution ticks off its checkboxes).
		if (mode === "plan" && modeState.planFilePath === undefined) {
			modeState.planFilePath = makePlanFilePath(ctx.cwd);
		}
		if (mode === "plan") mkdirSync(plansDir(), { recursive: true });

		// Keep tools we don't manage (other packages/MCP, built-in search tools
		// enabled via defaultTools), swap managed ones
		const preserved = pi.getActiveTools().filter((name) => !MANAGED_TOOLS.has(name));
		const builtins = pi.getFlag(BUILTIN_TOOLS_FLAG) === true ? BUILTIN_SEARCH_TOOLS : [];
		pi.setActiveTools([...new Set([...definition.tools, ...builtins, ...preserved])]);

		refreshStatus(ctx);
		persistState();
		syncBridge(ctx);
		syncGrants();
		if (previousMode !== mode) dropBlockedState();
		syncWorkingMessage(ctx);
		if (previousMode !== mode) flashMode(mode, ctx);

		// The mode text is a conversation message now, not part of the system prompt (a changed
		// prefix flushes the prompt cache and, behind some gateways, fails every later request of a
		// session with signed thinking, docs/adr/0008). Mid-run we steer it so the model sees the
		// new mode before its next request; when idle we send nothing and the next prompt delivers
		// it, because a message sent while idle either is buffered unpersisted (nextTurn) or would
		// repeat the block (steer).
		if (options.announce && previousMode !== mode) {
			modeState.note = switchNote(previousMode, mode);
			if (ctx.isIdle()) return;
			if (settingsState.config.modeInstructions === "prompt") {
				// the text is in the system prompt, recomposed on the next prompt: steer a short
				// announcement for the rest of this run, not the whole block again
				const planLine = mode === "plan" && modeState.planFilePath !== undefined ? `\n${planFileLine(modeState.planFilePath)}` : "";
				const note = modeState.note === "" ? "" : `\n${modeState.note}`;
				pi.sendMessage(
					{ customType: "pi-keeper-mode-change", content: `Mode changed: ${MODE_CHANGE_NOTICES[mode]}${planLine}${note}`, display: false },
					{ deliverAs: "steer" },
				);
				return;
			}
			const delivery = currentDelivery(ctx);
			if (delivery !== undefined) pi.sendMessage(delivery, { deliverAs: "steer" });
		}
	}
	function nextMode(): ModeName {
		return MODE_CYCLE[(MODE_CYCLE.indexOf(modeState.current) + 1) % MODE_CYCLE.length];
	}

	/** Runs the mode cycle for a shortcut pressed inside custom UI; true when the key was consumed. */
	const runModeShortcut = (data: string, ctx: ExtensionContext): boolean => {
		if (!isModeShortcut(data)) return false;
		switchMode(nextMode(), ctx);
		return true;
	};

	function noteChildLane(mode: ModeName, ctx: ExtensionContext): void {
		if (MODES[mode].unattended === true && !settingsState.config.subagentsFollowAuto)
			ctx.ui.notify(
				"subagents-follow-auto is off, but in agentic mode subagents run in the auto lane; what they would ask about is blocked.",
				"info",
			);
	}

	function switchMode(mode: ModeName, ctx: ExtensionContext, options: { announce?: boolean } = {}): void {
		if (childMode !== undefined) {
			ctx.ui.notify(`Subagent children stay in ${childMode} mode (set by the parent)`, "warning");
			return;
		}
		applyMode(mode, ctx, { announce: options.announce ?? true });
		noteChildLane(mode, ctx);
		ctx.ui.notify(`Mode: ${MODES[mode].badge}`, "info");
	}

	/** Reset closure state, then restore the current branch's last state. */
	function restoreState(ctx: ExtensionContext): void {
		modeState.current = "default";
		modeState.planFilePath = undefined;
		// A fresh session in default mode needs no state entry
		modeState.persisted = JSON.stringify({ mode: "default" });

		const entries = ctx.sessionManager.getBranch() as Array<{ type: string; customType?: string; data?: unknown }>;
		const last = entries.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY).pop();
		const data = last?.data as Partial<KeeperState> | undefined;
		const mode = parseMode(data?.mode);
		if (mode !== undefined) {
			modeState.current = mode;
			// only a plan file inside the plans dir: anything else would be writable in every mode
			const restored = typeof data?.planFilePath === "string" ? data.planFilePath : undefined;
			modeState.planFilePath = restored !== undefined && isInsideDir(restored, plansDir()) ? restored : undefined;
			modeState.persisted = JSON.stringify({ mode: data?.mode, planFilePath: modeState.planFilePath });
		}
		// A fork-context child copies the parent's state entries: ignore them (never auto, no plan file)
		if (childMode !== undefined) {
			modeState.current = childMode;
			modeState.planFilePath = undefined;
		}
		applyMode(modeState.current, ctx, { announce: false });
	}

	return { applyMode, nextMode, runModeShortcut, switchMode, noteChildLane, restoreState };
}
