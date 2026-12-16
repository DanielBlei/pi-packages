import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_FILE, parseDuration, formatDuration } from "../config.ts";
import { settingsPanel } from "../settings-panel.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { userDialog } from "./pure.ts";
import { settingValues, settingUsage, flowSettingText } from "./settings-values.ts";
import type { FlowSetting } from "./settings-values.ts";
import type { PanelSection, PanelResult } from "../settings-panel.ts";

export interface KeeperCommandDeps {
	pi: ExtensionAPI;
	flowSettings: () => FlowSetting[];
	flowPanelSections: () => PanelSection[];
	applyFlowSetting: (setting: FlowSetting, value: boolean | string | number, ctx: ExtensionContext) => PanelResult;
	applyFlowSettingOutLoud: (setting: FlowSetting, value: boolean | string | number, ctx: ExtensionContext) => PanelResult;
	setFlowSetting: (text: string, ctx: ExtensionContext) => void;
}

export function registerKeeperCommand({
	pi,
	flowSettings,
	flowPanelSections,
	applyFlowSetting,
	applyFlowSettingOutLoud,
	setFlowSetting,
}: KeeperCommandDeps) {
	pi.registerCommand("keeper", {
		description: "Show or change pi-keeper settings (/keeper <setting> <value>)",
		getArgumentCompletions: (prefix) => {
			const words = prefix.replace(/^\s+/, "").split(/\s+/);
			const settings = flowSettings();
			if (words.length === 1) {
				const items = settings
					.filter((s) => s.key.startsWith(words[0]))
					.map((s) => ({ value: `${s.key} `, label: s.key, description: s.label() }));
				return items.length > 0 ? items : null;
			}
			if (words.length === 2) {
				const setting = settings.find((s) => s.key === words[0]);
				if (setting === undefined) return null;
				const items = settingValues(setting)
					.filter((v) => v.startsWith(words[1]))
					.map((v) => ({ value: `${setting.key} ${v}`, label: v, description: setting.label() }));
				return items.length > 0 ? items : null;
			}
			return null;
		},
		handler: async (args, ctx) => {
			const text = args.trim();
			if (text !== "") return setFlowSetting(text, ctx);
			const settings = flowSettings();
			if (!ctx.hasUI) {
				const lines = [
					"pi-keeper settings:",
					...settings.map((s) => `  ${sanitizeForTerminal(s.label())} — ${s.summary}`),
					`Usage: /keeper <${settings.map((s) => `${s.key} ${settingUsage(s)}`).join(" | ")}>`,
				];
				ctx.ui.notify(sanitizeForTerminal(lines.join("\n")), "info");
				return;
			}
			// A TUI gets the sectioned panel (tabs, aligned columns); RPC and print
			// hosts have no custom components, so they keep the two-step select lists.
			if (ctx.mode === "tui") {
				await userDialog(ctx, () =>
					settingsPanel(ctx, `pi-keeper settings (${CONFIG_FILE})`, flowPanelSections(), {
						currentValue: (id) => {
							const setting = flowSettings().find((s) => s.key === id);
							return setting === undefined ? "" : flowSettingText(setting);
						},
						apply: (id, value) => {
							const setting = flowSettings().find((s) => s.key === id);
							if (setting === undefined) return { message: `Unknown setting: ${id}`, error: true };
							if (setting.kind === "duration") {
								const ms = parseDuration(value);
								if (ms === undefined)
									return { message: `${setting.name()}: type a duration like ${setting.presets.slice(0, 3).join(", ")}`, error: true };
								if (ms < setting.min || ms > setting.max)
									return {
										message: `${setting.name()} must be between ${formatDuration(setting.min)} and ${formatDuration(setting.max)}`,
										error: true,
									};
								return applyFlowSetting(setting, ms, ctx);
							}
							return applyFlowSetting(setting, setting.kind === "toggle" ? value === "on" : value, ctx);
						},
					}),
				);
				return;
			}
			for (;;) {
				const labels = settings.map((s) => sanitizeForTerminal(s.label()));
				const title = sanitizeForTerminal(`pi-keeper settings (${CONFIG_FILE})\nSelect a setting to change it, Esc to close`);
				const picked = await userDialog(ctx, () =>
					ctx.ui.select(title, labels, ctx.signal === undefined ? undefined : { signal: ctx.signal }),
				);
				const setting = picked === undefined ? undefined : settings[labels.indexOf(picked)];
				if (setting === undefined) return;
				if (setting.kind === "toggle") {
					if (applyFlowSettingOutLoud(setting, !setting.value(), ctx).error === true) return;
					continue;
				}
				if (setting.kind === "keys") {
					const typed = await userDialog(ctx, () =>
						ctx.ui.input(
							sanitizeForTerminal(`${setting.label()}\nType the keys, comma-separated; Esc to go back`),
							`e.g. ${setting.presets.join(" or ")}`,
							ctx.signal === undefined ? undefined : { signal: ctx.signal },
						),
					);
					if (typed === undefined || typed.trim() === "") continue;
					if (applyFlowSettingOutLoud(setting, typed, ctx).error === true) return;
					continue;
				}
				// a choice or a duration: a second list of its values, the current one marked; Esc goes back
				const values = setting.kind === "choice" ? setting.choices : setting.presets;
				const current = setting.kind === "choice" ? setting.value() : formatDuration(setting.value());
				const valueLabels = values.map((v) =>
					sanitizeForTerminal(
						`${setting.kind === "choice" ? v : formatDuration(parseDuration(v) ?? 0)}${(setting.kind === "choice" ? v : formatDuration(parseDuration(v) ?? 0)) === current ? " (current)" : ""}`,
					),
				);
				const chosen = await userDialog(ctx, () =>
					ctx.ui.select(
						sanitizeForTerminal(`${setting.label()}\nSelect a value, Esc to go back`),
						valueLabels,
						ctx.signal === undefined ? undefined : { signal: ctx.signal },
					),
				);
				const value = chosen === undefined ? undefined : values[valueLabels.indexOf(chosen)];
				if (value === undefined) continue;
				if (applyFlowSettingOutLoud(setting, setting.kind === "choice" ? value : (parseDuration(value) ?? 0), ctx).error === true) return;
			}
		},
	});
}
