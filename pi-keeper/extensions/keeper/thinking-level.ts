/** The thinking level of the session and of its children. */

import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildMode } from "../modes/prompts.ts";
import { type ThinkingLevelName, isThinkingLevel, childThinkingLevel } from "../thinking.ts";
import type { SessionGitRules } from "../session-grants.ts";
import type { SettingsState } from "./state.ts";

export interface ThinkingLevelDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	settingsState: Pick<SettingsState, "config">;
	sharedRules: () => SessionGitRules | undefined;
}

export function createThinkingLevel({ pi, childMode, settingsState, sharedRules }: ThinkingLevelDeps) {
	/** This session's thinking level, from the harness (the session's own level wins over the event copy). */
	function currentThinkingLevel(ctx: ExtensionContext): ThinkingLevelName | undefined {
		try {
			const level = pi.getThinkingLevel();
			if (isThinkingLevel(level)) return level;
		} catch {
			// an older harness: fall through to the context copy
		}
		return isThinkingLevel(ctx.thinkingLevel) ? ctx.thinkingLevel : undefined;
	}

	/**
	 * Child only: follow the parent's thinking level when `subagent-thinking` is
	 * `follow`, never lowering the level the child's own agent file asked for
	 * (`childThinkingLevel`). Runs at session start and before every run, so a
	 * parent that raises its level after the child started still reaches it.
	 * Only when the parent published a level: an older parent, or one without
	 * `follow`, leaves the child at its own level.
	 */
	function applyChildThinking(ctx: ExtensionContext): void {
		if (childMode === undefined || settingsState.config.subagentThinking === "role") return;
		const parent = sharedRules()?.thinking;
		if (!isThinkingLevel(parent)) return;
		const own = currentThinkingLevel(ctx);
		const next = childThinkingLevel(own, parent, settingsState.config.subagentThinking);
		if (next === undefined || next === own) return;
		try {
			pi.setThinkingLevel(next);
		} catch {
			// the level is not ours to set here: the child keeps the one it started with
		}
	}

	return { currentThinkingLevel, applyChildThinking };
}
