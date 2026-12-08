/** How the mode is told to the model and shown to the user. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildMode } from "../modes/prompts.ts";
import { MODES, MODE_ANNOUNCEMENTS, formatModeStatus, type ModeName } from "../modes/table.ts";
import { modeBlock, rulesBlock, type DeliveryDetails, MODE_MESSAGE, RULES_MESSAGE, type Delivery, nextDelivery } from "../prompt-blocks.ts";
import { contextBlock } from "../context-line.ts";
import { rulesLine } from "../rules-line.ts";
import { STATUS_KEY, FLASH_KEY, hasContent, PLAN_REENTRY_NOTE } from "./shared.ts";
import type { ModeState, GrantedState, SettingsState } from "./state.ts";
import type { ProjectState } from "./shared.ts";
import type { SessionGitRules } from "../session-grants.ts";

export interface ModeViewDeps {
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current" | "planFilePath" | "note" | "flashTimer" | "workingMessageSet">;
	grantState: Pick<GrantedState, "edits">;
	settingsState: Pick<SettingsState, "config">;
	scratchLine: () => string;
	laneLine: (ctx: ExtensionContext) => string;
	laneHint: () => string;
	syncProject: (ctx: { cwd: string }) => ProjectState;
	sharedRules: () => SessionGitRules | undefined;
	ownGrants: (cwd: string | undefined) => SessionGitRules;
}

export function createModeView({
	childMode,
	modeState,
	grantState,
	settingsState,
	scratchLine,
	laneLine,
	laneHint,
	syncProject,
	sharedRules,
	ownGrants,
}: ModeViewDeps) {
	/** The mode part of the message: everything that changes when the mode changes. A child has none. */
	function modeMessageText(): string {
		if (childMode !== undefined) return ""; // fixed, and it belongs in front of the agent's own text
		return modeBlock({
			modeText: MODES[modeState.current].prompt,
			mode: modeState.current,
			planFile: modeState.current === "plan" ? modeState.planFilePath : undefined,
			laneHint: laneHint(),
			scratch: scratchLine(),
			notes: modeState.note,
			tail: MODE_ANNOUNCEMENTS[modeState.current],
		});
	}

	/** The user's own rules and this session's grants, as the model is told them. */
	function rulesMessageText(ctx: ExtensionContext): string {
		// a locked child can reach no user and no file: the rules it cannot use are noise
		if (childMode !== undefined && laneLine(ctx).startsWith("Your lane: locked.")) return "";
		return rulesBlock(
			rulesLine({
				mode: childMode ?? modeState.current,
				project: syncProject(ctx).permissions,
				session: childMode === undefined ? ownGrants(undefined) : sharedRules(),
			}),
		);
	}

	/**
	 * What the newest delivered message already told the model, if it is still in context.
	 * `getBranch()` is compaction-blind (it walks parentId to the root), so only entries after
	 * the newest compaction entry are certainly kept; a kept-but-older one is simply re-sent.
	 * Only this session's own kind counts: a parent's mode message, a child's rules message
	 * (so a parent block copied into a forked child cannot vouch for the child, nor a stray
	 * rules message for a parent's mode text).
	 */
	function lastDelivery(ctx: ExtensionContext): DeliveryDetails | undefined {
		const branch = ctx.sessionManager.getBranch() as Array<{ type: string; customType?: string; details?: unknown }>;
		const ownType = childMode === undefined ? MODE_MESSAGE : RULES_MESSAGE;
		let compactionAt = -1;
		for (let i = 0; i < branch.length; i++) if (branch[i].type === "compaction") compactionAt = i;
		for (let i = branch.length - 1; i > compactionAt; i--) {
			const entry = branch[i];
			if (entry.type !== "custom_message" || entry.customType !== ownType) continue;
			const details = entry.details as Partial<DeliveryDetails> | undefined;
			if (childMode !== undefined && details?.mode !== "") continue;
			if (details === undefined || typeof details.mode !== "string" || typeof details.rules !== "string") return undefined;
			// an entry from before the context lines (details.context absent) reads as "": one resend names them
			return { mode: details.mode, rules: details.rules, context: typeof details.context === "string" ? details.context : "" };
		}
		return undefined;
	}

	/** The git and date lines for this session's own cwd. A locked child can run nothing: like the rules, the lines would be noise. */
	function contextMessageText(ctx: ExtensionContext): string {
		if (childMode !== undefined && laneLine(ctx).startsWith("Your lane: locked.")) return "";
		return contextBlock(ctx.cwd);
	}

	function currentDelivery(ctx: ExtensionContext): Delivery | undefined {
		return nextDelivery({
			mode: modeMessageText(),
			rules: rulesMessageText(ctx),
			context: contextMessageText(ctx),
			last: lastDelivery(ctx),
		});
	}

	function refreshStatus(ctx: ExtensionContext): void {
		ctx.ui.setStatus(
			STATUS_KEY,
			settingsState.config.modeStatus
				? formatModeStatus(ctx.ui.theme, modeState.current, grantState.edits && modeState.current === "default")
				: undefined,
		);
	}

	/** Remove the mode line and its timer. The context may be stale at shutdown; a failed clear is harmless. */
	function clearFlash(ctx: ExtensionContext): void {
		if (modeState.flashTimer !== undefined) clearTimeout(modeState.flashTimer);
		modeState.flashTimer = undefined;
		try {
			if (ctx.hasUI) ctx.ui.setWidget(FLASH_KEY, undefined);
		} catch {
			// the session is gone; nothing to clear
		}
	}

	/** Show `<icon> <badge> · Working` in plan and auto mode (`modeWorkingRow`). `force`: restore after a dialog overwrote the row. */
	function syncWorkingMessage(ctx: ExtensionContext, force = false): void {
		if (!ctx.hasUI) return;
		try {
			if (childMode !== undefined || modeState.current === "default" || !settingsState.config.modeWorkingRow) {
				// nothing to show: undo only what this function set (or what a dialog overwrote)
				if (modeState.workingMessageSet || force) ctx.ui.setWorkingMessage();
				modeState.workingMessageSet = false;
				return;
			}
			const { color, icon, badge } = MODES[modeState.current];
			ctx.ui.setWorkingMessage(`${ctx.ui.theme.fg(color, `${icon} ${badge}`)} \u00b7 Working`);
			modeState.workingMessageSet = true;
		} catch {
			// a stale context at shutdown; the row is gone with it
		}
	}

	/** Show the mode, in its color, above the prompt for `modeFlashSecs` when idle; a new flash replaces the old one. */
	function flashMode(mode: ModeName, ctx: ExtensionContext): void {
		clearFlash(ctx);
		// a run is active: the working row carries the mode instead of a line above the prompt
		if (!ctx.hasUI || settingsState.config.modeFlashSecs <= 0 || !ctx.isIdle()) return;
		const { color, icon, badge } = MODES[mode];
		ctx.ui.setWidget(FLASH_KEY, [ctx.ui.theme.fg(color, `${icon} ${badge}`)]);
		modeState.flashTimer = setTimeout(() => clearFlash(ctx), settingsState.config.modeFlashSecs * 1000);
		modeState.flashTimer.unref?.();
	}

	/** The note a switch adds: re-entering plan mode with an existing plan, or leaving it by hand. */
	function switchNote(previousMode: ModeName, mode: ModeName): string {
		if (mode === "plan") return modeState.planFilePath !== undefined && hasContent(modeState.planFilePath) ? PLAN_REENTRY_NOTE : "";
		return previousMode === "plan" && modeState.planFilePath !== undefined && hasContent(modeState.planFilePath)
			? `The plan file is at ${modeState.planFilePath} if you need it.`
			: "";
	}

	return { modeMessageText, rulesMessageText, currentDelivery, refreshStatus, clearFlash, syncWorkingMessage, flashMode, switchNote };
}
