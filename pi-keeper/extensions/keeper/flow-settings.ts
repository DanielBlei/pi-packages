/** The /keeper settings and how they are changed. */

import { getAgentDir, type ExtensionContext, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildMode } from "../modes/prompts.ts";
import { SUBAGENT_THINKING_MODES, type SubagentThinkingMode } from "../thinking.ts";
import { withDialogLock } from "../dialog-lock.ts";
import { setPreviewTextColor } from "../dialog.ts";
import {
	type CcExtensionsStatus,
	ccExtensionsLoaded,
	ccExtensionsStatus,
	ccSettingsPath,
	excludeExitPlanMode,
} from "../cc-extensions-compat.ts";
import {
	saveConfig,
	POPUP_MODES,
	type BackgroundAskPopup,
	MIN_BACKGROUND_ASK_TIMEOUT_MS,
	MAX_BACKGROUND_ASK_TIMEOUT_MS,
	formatDuration,
	PREVIEW_TEXT_COLORS,
	effectiveCommandColors,
	type PreviewTextColor,
	CONFIG_FILE,
	parseDuration,
	parseModeShortcuts,
	DEFAULT_MODE_SHORTCUTS,
} from "../config.ts";
import type { PanelSection, PanelItem, PanelResult } from "../settings-panel.ts";
import { sanitizeForTerminal } from "../preview.ts";
import {
	AGENTIC_ROW_CHOICES,
	AGENTIC_WAIT_CHOICES,
	highlighterLoaded,
	type FlowSetting,
	MODE_FLASH_CHOICES,
	modeFlashChoice,
	flowSections,
	settingUsage,
} from "./settings-values.ts";
import type { CrossSessionState, SettingsState } from "./state.ts";
import type { ThinkingLevelName } from "../thinking.ts";

export interface FlowSettingsDeps {
	crossSession: Pick<CrossSessionState, "parentThinking">;
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	settingsState: Pick<SettingsState, "config" | "ccPromptSession">;
	syncGrants: () => void;
	currentThinkingLevel: (ctx: ExtensionContext) => ThinkingLevelName | undefined;
	syncBridge: (ctx: ExtensionContext) => void;
	startAsks: (ctx: ExtensionContext) => void;
	refreshStatus: (ctx: ExtensionContext) => void;
	syncWorkingMessage: (ctx: ExtensionContext, force?: boolean) => void;
}

export function createFlowSettings({
	crossSession,
	pi,
	childMode,
	settingsState,
	syncGrants,
	currentThinkingLevel,
	syncBridge,
	startAsks,
	refreshStatus,
	syncWorkingMessage,
}: FlowSettingsDeps) {
	// the keys registered when the extension loaded (keeper/shortcuts.ts): pi binds shortcuts once, so a change waits for /reload
	const boundShortcuts = settingsState.config.modeShortcuts.join(", ");
	function modeShortcutsNote(): string {
		const now = settingsState.config.modeShortcuts.join(", ");
		return now === boundShortcuts ? now : `${now} (after /reload; now ${boundShortcuts})`;
	}

	function modeFlashNote(): string {
		const secs = settingsState.config.modeFlashSecs;
		return secs <= 0 ? "off" : `${secs} s`;
	}

	/** The wait in the form of its choices, so a listed value matches one of them; a hand-edited one shows as it is. */
	function agenticWait(): string {
		const ms = settingsState.config.agenticAskTimeoutMs;
		return ms === 0 ? "off" : (AGENTIC_WAIT_CHOICES.find((choice) => parseDuration(choice) === ms) ?? formatDuration(ms));
	}
	const agenticRow = (): string =>
		settingsState.config.agenticBlocksInARow === 0 ? "off" : String(settingsState.config.agenticBlocksInARow);

	/** The command color as the panel and the listings show it: the value in effect, and how it got there. */
	function commandColorsNote(): string {
		const loaded = highlighterLoaded();
		if (settingsState.config.commandColors === undefined)
			return loaded ? "shell-highlight (default)" : "dim (default; pi-shell-highlight not installed)";
		if (settingsState.config.commandColors === "shell-highlight" && !loaded) return "shell-highlight (not installed: using dim)";
		return settingsState.config.commandColors;
	}

	/** pi-cc-extensions: pi lists its `/ccstyle` command (the fact the status check trusts most). */
	function ccExtensionsStatusNow(): CcExtensionsStatus {
		return ccExtensionsStatus(getAgentDir(), ccExtensionsLoaded(pi.getCommands()));
	}

	/**
	 * Parent sessions with a UI, once per session: a dialog when pi-cc-extensions hides the plan
	 * approval and nothing has fixed it. It takes the dialog lock, so it never replaces an open
	 * permission dialog. Scheduled from session_start, so startup does not wait for the user.
	 */
	async function offerCcExtensionsFix(ctx: ExtensionContext): Promise<void> {
		if (!settingsState.config.ccExtensionsPrompt) return;
		const id = ctx.sessionManager.getSessionId();
		if (settingsState.ccPromptSession === id || ccExtensionsStatusNow() !== "needs-fix") return;
		settingsState.ccPromptSession = id;
		const path = sanitizeForTerminal(ccSettingsPath(getAgentDir()));
		const APPLY = `Apply the fix to ${path}`;
		const EDITOR = "Put a prompt for the agent in the editor";
		const LATER = "Not now";
		const NEVER = "Don't ask again";
		const picked = await withDialogLock(
			ctx,
			() =>
				ctx.ui.select(
					`pi-cc-extensions hides pi-keeper's plan approval\npi-cc-extensions restyles tool rows, so the plan in plan mode's approval dialog is not shown. Adding exit_plan_mode to excludeRenderers in ${path} fixes it.`,
					[APPLY, EDITOR, LATER, NEVER],
					ctx.signal === undefined ? undefined : { signal: ctx.signal },
				),
			ctx.signal,
		);
		if (picked === APPLY) {
			const problem = excludeExitPlanMode(getAgentDir());
			if (problem !== undefined) ctx.ui.notify(sanitizeForTerminal(problem), "error");
			else ctx.ui.notify(`Added exit_plan_mode to excludeRenderers in ${path}. Run /reload (or restart pi) to apply it.`, "info");
		} else if (picked === EDITOR) {
			ctx.ui.setEditorText(
				`Add "exit_plan_mode" to the "excludeRenderers" list in ${path}, creating the list if it is missing and keeping every other setting unchanged. Then tell me to run /reload.`,
			);
		} else if (picked === NEVER) {
			const problem = saveConfig(getAgentDir(), { ccExtensionsPrompt: false });
			if (problem !== undefined) ctx.ui.notify(sanitizeForTerminal(problem), "error");
			else settingsState.config = { ...settingsState.config, ccExtensionsPrompt: false };
		}
	}

	function flowSettings(): FlowSetting[] {
		return [
			{
				kind: "toggle",
				key: "subagents-follow-auto",
				value: () => settingsState.config.subagentsFollowAuto,
				name: () => "Subagents follow auto mode",
				label: () => `Subagents follow auto mode: ${settingsState.config.subagentsFollowAuto ? "on" : "off"}`,
				summary:
					"On (default): when this session is in auto, subagents run in auto too, as long as they can ask you. Off: they run in default. In agentic mode they always run by the auto rules, and what would ask is blocked. In plan mode subagents are always read-only.",
				set(value, ctx) {
					const problem = saveConfig(getAgentDir(), { subagentsFollowAuto: value });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, subagentsFollowAuto: value };
					syncBridge(ctx); // the next launch picks up the new child mode
					return undefined;
				},
			},
			{
				kind: "toggle",
				key: "project-exact-commands",
				value: () => settingsState.config.projectExactCommands,
				name: () => "Allow exact commands in project",
				label: () => `Offer "always allow in this project" for exact commands: ${settingsState.config.projectExactCommands ? "on" : "off"}`,
				summary:
					'On: for a command no prefix can safely cover (an interpreter call such as `python3 x.py`), the dialog also offers "always allow" for that exact command, in the current project only, saved to .pi/settings.local.json. Off: such a command can be allowed for this session at most.',
				set(value, ctx) {
					const problem = saveConfig(getAgentDir(), { projectExactCommands: value });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, projectExactCommands: value };
					return undefined;
				},
			},
			{
				kind: "toggle",
				key: "project-command-approvals",
				value: () => settingsState.config.projectCommandApprovals,
				name: () => "Allow commands in project",
				label: () => `Offer "always allow in this project" for commands: ${settingsState.config.projectCommandApprovals ? "on" : "off"}`,
				summary:
					"On: the command dialog also offers \"always allow\" for the command's prefix (for example `npm test *`) and for fetch hosts, in the current project only. It is saved to this project's .pi/settings.local.json; other projects still ask. Off: command approvals last for one call or this session.",
				set(value) {
					const problem = saveConfig(getAgentDir(), { projectCommandApprovals: value });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, projectCommandApprovals: value };
					return undefined;
				},
			},
			{
				kind: "toggle",
				key: "project-read-approvals",
				value: () => settingsState.config.projectReadApprovals,
				name: () => "Allow read dirs in project",
				label: () =>
					`Offer "always allow in this project" for outside read directories: ${settingsState.config.projectReadApprovals ? "on" : "off"}`,
				summary:
					'Reads inside the current project never ask. On: when the agent reads a directory outside the project, the dialog also offers "always allow reading from that directory while working in this project", saved to this project\'s .pi/settings.local.json; other projects still ask, and secret files still ask. Off: an outside directory can be allowed once or for this session.',
				set(value) {
					const problem = saveConfig(getAgentDir(), { projectReadApprovals: value });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, projectReadApprovals: value };
					return undefined;
				},
			},
			{
				kind: "toggle",
				key: "background-asks",
				value: () => settingsState.config.backgroundAsks,
				name: () => "Background subagents can ask you",
				label: () => `Background subagents can ask you: ${settingsState.config.backgroundAsks ? "on" : "off"}`,
				summary:
					"On: a background subagent's permission ask opens a dialog here. Off: its asks are denied, and \"Run auto when a background subagent can't ask\" sets its mode.",
				set(value, ctx) {
					const problem = saveConfig(getAgentDir(), { backgroundAsks: value });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, backgroundAsks: value };
					// the ask server (and its heartbeat) runs only while asks are on; pending asks are denied when it stops
					startAsks(ctx);
					// child entry files read the config at child launch, so no syncBridge here
					return undefined;
				},
			},
			{
				kind: "choice",
				key: "subagent-thinking",
				choices: SUBAGENT_THINKING_MODES,
				value: () => settingsState.config.subagentThinking,
				name: () => "Subagent thinking",
				label: () => `Subagent thinking: ${settingsState.config.subagentThinking}`,
				summary:
					"follow: each subagent thinks at its own level or this session's, whichever is higher. role: it keeps the level from its agent file.",
				set(value, ctx) {
					const problem = saveConfig(getAgentDir(), { subagentThinking: value as SubagentThinkingMode });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, subagentThinking: value as SubagentThinkingMode };
					// a parent publishes its level to children through the relay/snapshot
					crossSession.parentThinking = currentThinkingLevel(ctx);
					syncGrants();
					return undefined;
				},
			},
			{
				kind: "toggle",
				key: "background-auto-fallback",
				value: () => settingsState.config.backgroundAutoFallback,
				name: () => "Auto when background can't ask",
				label: () => `Run auto when a background subagent can't ask: ${settingsState.config.backgroundAutoFallback ? "on" : "off"}`,
				summary:
					"Only for a background subagent that can't ask you. On: it runs in auto; dangerous commands, secrets and protected paths are still denied. Off: it runs in default, so its asks are denied.",
				set(value, ctx) {
					const problem = saveConfig(getAgentDir(), { backgroundAutoFallback: value });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, backgroundAutoFallback: value };
					// child-default.ts / child-auto.ts read the config at child
					// launch, so no syncBridge here (unlike subagents-follow-auto)
					return undefined;
				},
			},
			{
				kind: "choice",
				key: "background-ask-popup",
				choices: POPUP_MODES,
				value: () => settingsState.config.backgroundAskPopup,
				name: () => "When background asks pop up",
				label: () => `When background asks pop up: ${settingsState.config.backgroundAskPopup}`,
				summary:
					"always (default): as soon as no other dialog is open. idle: when this session is idle; until then a badge shows and /approvals opens it. badge: only through /approvals.",
				set(value, ctx) {
					const problem = saveConfig(getAgentDir(), { backgroundAskPopup: value as BackgroundAskPopup });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, backgroundAskPopup: value as BackgroundAskPopup };
					// the ask server reads the policy at every poll; nothing to restart
					return undefined;
				},
			},
			{
				kind: "duration",
				key: "background-ask-timeout",
				presets: ["1m", "2m", "5m", "10m", "15m", "30m"],
				min: MIN_BACKGROUND_ASK_TIMEOUT_MS,
				max: MAX_BACKGROUND_ASK_TIMEOUT_MS,
				value: () => settingsState.config.backgroundAskTimeoutMs,
				name: () => "Background ask timeout",
				label: () => `Background ask timeout: ${formatDuration(settingsState.config.backgroundAskTimeoutMs)}`,
				summary: "How long a background subagent waits for your answer before its ask is denied: 10s to 30m, for example 90s, 5m or 2m30s.",
				set(value) {
					const problem = saveConfig(getAgentDir(), { backgroundAskTimeoutMs: value });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, backgroundAskTimeoutMs: value };
					// the ask server reads its limit at every poll; child entry files read the config at child launch
					return undefined;
				},
			},
			{
				kind: "choice",
				key: "command-colors",
				choices: PREVIEW_TEXT_COLORS,
				value: () => effectiveCommandColors(settingsState.config.commandColors, highlighterLoaded()),
				unsaved: () => settingsState.config.commandColors === undefined,
				name: () => "Command colors",
				label: () => `Command colors in the dialog: ${commandColorsNote()}`,
				summary:
					"How the dialog colors long commands. shell-highlight colors command names and heredoc languages; it is the default when pi-shell-highlight is installed (pi install npm:pi-shell-highlight). builtin-syntax: pi's own highlighter. dim, muted, text: plain colors.",
				set(value) {
					const problem = saveConfig(getAgentDir(), { commandColors: value as PreviewTextColor });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, commandColors: value as PreviewTextColor };
					setPreviewTextColor(settingsState.config.commandColors); // the next dialog uses it, no reload
					return undefined;
				},
			},
			{
				kind: "toggle",
				key: "mode-status",
				value: () => settingsState.config.modeStatus,
				name: () => "Mode in the footer",
				label: () => `Mode in the footer: ${settingsState.config.modeStatus ? "on" : "off"}`,
				summary:
					"Shows the current mode (default, auto, agentic, plan) in the footer status line. Off hides it; the mode still applies, and the mode line after a switch and Alt+M work as before.",
				set(value, ctx) {
					const problem = saveConfig(getAgentDir(), { modeStatus: value });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, modeStatus: value };
					if (ctx.hasUI && childMode === undefined) refreshStatus(ctx); // the footer follows at once
					return undefined;
				},
			},
			{
				kind: "toggle",
				key: "mode-working-row",
				value: () => settingsState.config.modeWorkingRow,
				name: () => "Mode in the working row",
				label: () => `Mode in the working row: ${settingsState.config.modeWorkingRow ? "on" : "off"}`,
				summary:
					'While the agent works in any mode but default, the working row reads "\u00bb auto \u00b7 Working" so the mode is in front of you. Off by default: the footer already shows the mode. Default mode keeps pi\'s own text.',
				set(value, ctx) {
					const problem = saveConfig(getAgentDir(), { modeWorkingRow: value });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, modeWorkingRow: value };
					syncWorkingMessage(ctx); // the working row follows at once
					return undefined;
				},
			},
			{
				kind: "keys",
				key: "mode-shortcuts",
				presets: ["ctrl+shift+m, alt+m", "alt+k", "f6", "default"],
				value: () => settingsState.config.modeShortcuts.join(", "),
				name: () => "Mode shortcut",
				label: () => `Mode shortcut: ${modeShortcutsNote()}`,
				summary:
					"The keys that cycle default → auto → agentic → plan, comma-separated: ctrl+shift+m, alt+m (the default), alt+k, f6. Use ctrl, alt or super with a key; F1 to F12 work alone. default restores the pair. Applies after /reload.",
				set(value) {
					const parsed = parseModeShortcuts(value);
					if ("problem" in parsed) return parsed.problem;
					const builtIn = parsed.keys.join(",") === DEFAULT_MODE_SHORTCUTS.join(",");
					const problem = saveConfig(getAgentDir(), { modeShortcuts: builtIn ? null : parsed.keys });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, modeShortcuts: parsed.keys };
					return undefined;
				},
			},
			{
				kind: "choice",
				key: "mode-flash",
				choices: MODE_FLASH_CHOICES,
				value: () => modeFlashChoice(settingsState.config.modeFlashSecs),
				name: () => "Mode line after a switch",
				label: () => `Mode line after a switch: ${modeFlashNote()}`,
				summary:
					"Shows the mode, in its color: above the prompt for this long after a switch while idle (1s, 2s, 3s or 5s). For another length between 0.1 and 10 seconds, set modeFlashSecs in the file.",
				set(value, ctx) {
					const secs = value === "off" ? 0 : Number.parseFloat(value);
					const problem = saveConfig(getAgentDir(), { modeFlashSecs: secs });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, modeFlashSecs: secs }; // the next switch uses it, no reload
					syncWorkingMessage(ctx); // the working row follows at once
					return undefined;
				},
			},
			{
				kind: "choice",
				key: "agentic-ask-timeout",
				choices: AGENTIC_WAIT_CHOICES,
				value: agenticWait,
				name: () => "Wait for an answer",
				label: () => `Agentic, wait for an answer: ${agenticWait()}`,
				summary:
					"In agentic mode, how long a call the model escalates waits for you before it stays blocked and the work goes on. off: never ask; /blocked still approves it later. For another length between 5 seconds and 30 minutes, set agenticAskTimeoutMs in the file.",
				set(value) {
					const ms = value === "off" ? 0 : (parseDuration(value) ?? settingsState.config.agenticAskTimeoutMs);
					const problem = saveConfig(getAgentDir(), { agenticAskTimeoutMs: ms });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, agenticAskTimeoutMs: ms };
					return undefined;
				},
			},
			{
				kind: "choice",
				key: "agentic-blocks-in-a-row",
				choices: AGENTIC_ROW_CHOICES,
				value: agenticRow,
				name: () => "Blocked turns in a row",
				label: () => `Agentic, blocked turns in a row: ${agenticRow()}`,
				summary:
					"In agentic mode, after this many turns in which every call was blocked the model is told to stop trying variants; after twice as many the run ends. For another number up to 50, set agenticBlocksInARow in the file.",
				set(value) {
					const turns = value === "off" ? 0 : Number(value);
					const problem = saveConfig(getAgentDir(), { agenticBlocksInARow: turns });
					if (problem !== undefined) return problem;
					settingsState.config = { ...settingsState.config, agenticBlocksInARow: turns };
					return undefined;
				},
			},
		];
	}

	/** The panel's sections, with each row's current value and help text. */
	function flowPanelSections(): PanelSection[] {
		const settings = flowSettings();
		const rows = (keys: readonly string[]): PanelItem[] =>
			keys.flatMap((key): PanelItem[] => {
				const setting = settings.find((s) => s.key === key);
				if (setting === undefined) return [];
				const values = setting.kind === "toggle" ? ["on", "off"] : setting.kind === "choice" ? [...setting.choices] : undefined;
				return [
					{
						id: setting.key,
						label: setting.name(),
						// the colors row carries a note about the value in effect; the value column has room for the name only
						description: setting.key === "command-colors" ? `${setting.summary} Now: ${commandColorsNote()}.` : setting.summary,
						...(values === undefined
							? { placeholder: `e.g. ${(setting as { presets: readonly string[] }).presets.slice(0, 3).join(", ")}` }
							: { values }),
					},
				];
			});
		return flowSections().map((section) => ({
			id: section.id,
			label: section.label,
			items: section.groups.flatMap((group) => rows(group.keys)),
			// a single unnamed group needs no heading
			...(section.groups.length > 1 || section.groups.some((g) => g.label !== "")
				? { groups: section.groups.map((g) => ({ label: g.label, items: rows(g.keys) })) }
				: {}),
		}));
	}

	/**
	 * Apply `value` (already in the form the setting takes) unless it is the
	 * current one. Returns the message to show and whether it is an error; the
	 * caller decides where (a notification, or the panel's footer).
	 */
	function applyFlowSetting(setting: FlowSetting, value: boolean | string | number, ctx: ExtensionContext): PanelResult {
		if (value === setting.value() && (setting.kind !== "choice" || setting.unsaved?.() !== true))
			return { message: `${setting.label()} (unchanged)` };
		const problem = (setting.set as (value: boolean | string | number, ctx: ExtensionContext) => string | undefined)(value, ctx);
		if (problem !== undefined) return { message: `Could not save the setting: ${problem}`, error: true };
		return { message: `${setting.label()} — saved to ${CONFIG_FILE}` };
	}

	function applyFlowSettingOutLoud(setting: FlowSetting, value: boolean | string | number, ctx: ExtensionContext): PanelResult {
		const result = applyFlowSetting(setting, value, ctx);
		ctx.ui.notify(sanitizeForTerminal(result.message), result.error === true ? "error" : "info");
		return result;
	}

	/** `/keeper <key> <value>` (a toggle also without a value: flip it). A warning on anything unusable. */
	function setFlowSetting(text: string, ctx: ExtensionContext): void {
		const words = text.split(/\s+/);
		const setting = flowSettings().find((s) => s.key === words[0]);
		if (setting === undefined) {
			ctx.ui.notify(
				sanitizeForTerminal(
					`Unknown setting: ${words[0]}. Valid: ${flowSettings()
						.map((s) => s.key)
						.join(", ")}`,
				),
				"error",
			);
			return;
		}
		const wanted = words[1];
		const usage = (): void => ctx.ui.notify(sanitizeForTerminal(`Usage: /keeper ${setting.key} ${settingUsage(setting)}`), "error");
		if (setting.kind === "keys") {
			// "ctrl+shift+m, alt+m": the keys may be several words
			if (wanted === undefined) return usage();
			applyFlowSettingOutLoud(setting, words.slice(1).join(" "), ctx);
			return;
		}
		if (words.length > 2 || (wanted === undefined && setting.kind !== "toggle")) return usage();
		switch (setting.kind) {
			case "toggle": {
				if (wanted !== undefined && wanted !== "on" && wanted !== "off") return usage();
				applyFlowSettingOutLoud(setting, wanted === undefined ? !setting.value() : wanted === "on", ctx);
				return;
			}
			case "choice": {
				if (wanted === undefined || !setting.choices.includes(wanted)) return usage();
				applyFlowSettingOutLoud(setting, wanted, ctx);
				return;
			}
			case "duration": {
				const ms = wanted === undefined ? undefined : parseDuration(wanted);
				if (ms === undefined) return usage();
				if (ms < setting.min || ms > setting.max) {
					ctx.ui.notify(
						sanitizeForTerminal(
							`${setting.key} must be between ${formatDuration(setting.min)} and ${formatDuration(setting.max)}, not ${formatDuration(ms)}`,
						),
						"error",
					);
					return;
				}
				applyFlowSettingOutLoud(setting, ms, ctx);
				return;
			}
		}
	}

	return { offerCcExtensionsFix, flowSettings, flowPanelSections, applyFlowSetting, applyFlowSettingOutLoud, setFlowSetting };
}
