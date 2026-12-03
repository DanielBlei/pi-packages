/** Where a session or its child runs: its cwd check, lane line and lane hint. */

import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { LAUNCH_TOOLS } from "../modes/tool-names.ts";
import type { ChildMode } from "../modes/prompts.ts";
import { childLaneLine, parentLaneHint } from "../child-lane.ts";
import { backgroundAsksEnabled } from "../config.ts";
import { childCwdProblem } from "../child-cwd.ts";
import { PARENT_SESSION_ENV, type SessionGitRules } from "../session-grants.ts";
import { findUiRelay } from "../ui-relay.ts";
import type { ModeState, AsksState, LaneState, SettingsState } from "./state.ts";

export interface LaneDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current">;
	asksState: Pick<AsksState, "parentAsks">;
	laneState: LaneState;
	settingsState: Pick<SettingsState, "config">;
	sharedRules: () => SessionGitRules | undefined;
}

export function createLane({ pi, childMode, modeState, asksState, laneState, settingsState, sharedRules }: LaneDeps) {
	/** Child only: why this child's cwd is refused, or undefined (see child-cwd.ts). */
	function cwdProblem(ctx: ExtensionContext): string | undefined {
		if (childMode === undefined) return undefined;
		const anchor = sharedRules()?.cwd;
		// the env names a parent session: a missing anchor then means its grants are unreadable. Fail closed
		// only in auto, where nothing else stops work outside the project; in default and plan the child's
		// asks are denied anyway, and a nested child (whose parent publishes no snapshot) keeps reading.
		const parentExpected = modeState.current === "auto" && (process.env[PARENT_SESSION_ENV] ?? "") !== "";
		const key = `${ctx.cwd}\0${anchor ?? ""}\0${parentExpected}`;
		if (laneState.cwdCheck?.key !== key) laneState.cwdCheck = { key, problem: childCwdProblem(ctx.cwd, anchor, undefined, parentExpected) };
		return laneState.cwdCheck.problem;
	}

	function laneLine(ctx: ExtensionContext): string {
		if (childMode === undefined) return "";
		const problem = cwdProblem(ctx);
		if (problem !== undefined) {
			return `Your lane: locked. ${problem[0].toUpperCase()}${problem.slice(1)}, so every tool call is denied except contact_supervisor and your report artifact: do not retry, and do not probe another tool or another path. Report this, and ask the parent to relaunch you inside its project.`;
		}
		const relay = findUiRelay() !== undefined;
		const tools = pi.getActiveTools();
		const key = `${childMode}:${relay}:${asksState.parentAsks}:${tools.join(",")}`;
		if (laneState.line?.key !== key)
			laneState.line = {
				key,
				line: childLaneLine({ mode: childMode, relay, parentAsks: !relay && asksState.parentAsks, activeTools: tools }),
			};
		return laneState.line.line;
	}

	function laneHint(): string {
		if (childMode !== undefined || !LAUNCH_TOOLS.some((name) => pi.getActiveTools().includes(name))) return "";
		const asks = backgroundAsksEnabled(settingsState.config);
		const key = `${modeState.current}:${settingsState.config.backgroundAutoFallback}:${asks}`;
		if (laneState.hint?.key !== key)
			laneState.hint = { key, line: parentLaneHint(modeState.current, settingsState.config.backgroundAutoFallback, asks) };
		return laneState.hint.line;
	}

	/**
	 * Parent only: how a background child's request is judged. The request is
	 * untrusted, so only its call and cwd are used. The mode is the one this
	 * parent gives a background child (backgroundChildMode), whatever the
	 * request claims. The call goes through decide() with the rules and grants
	 * an in-process child with a relay would get (evalContext: this session's
	 * grants, the project rules of the request's cwd, no exact-command or
	 * workflow grants), and a cwd outside this session's project is locked out
	 * exactly as cwdProblem() locks such a child.
	 */

	function realCwdOf(cwd: string): string {
		let real = laneState.realCwds.get(cwd);
		if (real === undefined) {
			try {
				real = realpathSync(cwd);
			} catch {
				real = cwd;
			}
			if (laneState.realCwds.size >= 64) laneState.realCwds.clear();
			laneState.realCwds.set(cwd, real);
		}
		return real;
	}

	return { cwdProblem, laneLine, laneHint, realCwdOf };
}
