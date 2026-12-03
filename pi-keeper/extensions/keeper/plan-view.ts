/** Opening and showing the plan, and picking a mode. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { MODES, MODE_CYCLE, type ModeName } from "../modes/table.ts";
import { selectModeDialog } from "../dialog.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { patternText, hasContent } from "./shared.ts";
import { userDialog } from "./pure.ts";
import type { ModeState, ProjectRulesState, GrantedState } from "./state.ts";
import type { LoadedRules } from "../project-rules/store.ts";
import type { ProjectState } from "./shared.ts";

export interface PlanViewDeps {
	modeState: Pick<ModeState, "current" | "planFilePath">;
	projectRulesState: Pick<ProjectRulesState, "ignoredKey">;
	grantState: Pick<GrantedState, "grants">;
	keyOf: (loaded: LoadedRules) => string;
	allowActive: (loaded: LoadedRules) => boolean;
	syncProject: (ctx: { cwd: string }) => ProjectState;
	runModeShortcut: (data: string, ctx: ExtensionContext) => boolean;
	switchMode: (mode: ModeName, ctx: ExtensionContext, options?: { announce?: boolean }) => void;
}

export function createPlanView({
	modeState,
	projectRulesState,
	grantState,
	keyOf,
	allowActive,
	syncProject,
	runModeShortcut,
	switchMode,
}: PlanViewDeps) {
	/**
	 * `/mode` without arguments: a selector listing the modes with the current
	 * one marked; Esc keeps it. Without a UI (a headless child) the state is
	 * shown as text instead — the rules summary lives in /permissions, but a
	 * session without a selector still needs the whole picture.
	 */
	async function selectMode(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) {
			const { loaded } = syncProject(ctx);
			const lines = [`Current mode: ${MODES[modeState.current].badge}`];
			if (loaded.exists) {
				const { allow, ask, deny, readDirs, fetchHosts, allowVerbatim, allowTools, askTools, denyTools } = loaded.rules;
				const state =
					allow.length + readDirs.length + fetchHosts.length + allowVerbatim.length + allowTools.length === 0
						? ""
						: allowActive(loaded)
							? " (loaded)"
							: projectRulesState.ignoredKey === keyOf(loaded)
								? " (ignored this session)"
								: " (awaiting review)";
				lines.push(
					`Project rules (${loaded.file}): allow ${allow.length + readDirs.length + fetchHosts.length + allowVerbatim.length + allowTools.length}${state}, ask ${ask.length + askTools.length}, deny ${deny.length + denyTools.length}`,
				);
				for (const [list, rules] of [
					["allow", [...allow, ...allowVerbatim, ...allowTools]],
					["ask", [...ask, ...askTools]],
					["deny", [...deny, ...denyTools]],
				] as const) {
					for (const rule of rules) lines.push(`  ${list}: ${rule.text}`);
				}
			}
			const session = [
				...grantState.grants.prefixes.map((tokens) => patternText({ tokens, exact: false })),
				...grantState.grants.exact.map((tokens) => patternText({ tokens, exact: true })),
			];
			if (grantState.grants.verbatim.length > 0)
				session.push(`${grantState.grants.verbatim.length} exact command${grantState.grants.verbatim.length === 1 ? "" : "s"}`);
			if (session.length > 0) lines.push(`Session rules: ${session.join(", ")}`);
			lines.push("/permissions lists, removes and adds rules");
			lines.push(`Usage: /mode [${MODE_CYCLE.join("|")}]`);
			ctx.ui.notify(sanitizeForTerminal(lines.join("\n")), "info");
			return;
		}
		const index = await userDialog(ctx, () =>
			selectModeDialog(
				ctx,
				MODE_CYCLE.map((m) => ({
					icon: MODES[m].icon,
					badge: MODES[m].badge,
					color: MODES[m].color,
					description: MODES[m].description,
					current: m === modeState.current,
				})),
				`Current mode: ${MODES[modeState.current].icon} ${MODES[modeState.current].badge}\nPick a mode (Esc keeps it)`,
				ctx.signal,
				(data) => runModeShortcut(data, ctx),
			),
		);
		const mode = index === undefined ? undefined : MODE_CYCLE[index];
		if (mode !== undefined) switchMode(mode, ctx);
	}

	/** `/plan` while planning: the plan file's path and content. */
	function showPlan(ctx: ExtensionContext): void {
		if (modeState.planFilePath === undefined || !hasContent(modeState.planFilePath)) {
			ctx.ui.notify(sanitizeForTerminal(`No plan yet. Plan file: ${modeState.planFilePath ?? "(none)"}`), "info");
			return;
		}
		ctx.ui.notify(
			sanitizeForTerminal(`Plan file: ${modeState.planFilePath}\n\n${readFileSync(modeState.planFilePath, "utf8").trim()}`),
			"info",
		);
	}

	/** `/plan open`: edit the plan file in pi's editor (any mode); changed text is written back. */
	async function openPlan(ctx: ExtensionContext): Promise<void> {
		if (modeState.planFilePath === undefined || !existsSync(modeState.planFilePath)) {
			ctx.ui.notify("No plan file in this session", "info");
			return;
		}
		const plan = readFileSync(modeState.planFilePath, "utf8");
		const revised = await userDialog(ctx, () => ctx.ui.editor("Edit plan", plan));
		// the external editor strips a trailing newline: compare without it
		if (revised === undefined || revised.trimEnd() === plan.trimEnd()) return;
		try {
			writeFileSync(modeState.planFilePath, `${revised.trim()}\n`);
			ctx.ui.notify("Plan updated", "info");
		} catch (error) {
			ctx.ui.notify(`Could not save the edited plan: ${(error as Error).message}`, "error");
		}
	}

	return { selectMode, showPlan, openPlan };
}
