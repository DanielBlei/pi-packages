/** What a /keeper setting is, and the values it takes. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RuleList } from "../project-rules/parse.ts";
import { commandHighlighter } from "../shell-highlight-bridge.ts";
import { formatDuration } from "../config.ts";

export const LISTS: readonly RuleList[] = ["allow", "ask", "deny"];

/** One line per rule and flag, with what removing it does. */
export interface PermissionEntry {
	label: string;
	/** The confirmation's title when `label` is cut short. */
	detail?: string;
	remove: () => void;
}

/** The select hands back only the picked text, so entries that read the same are numbered. */
export function distinctLabels(labels: readonly string[]): string[] {
	const taken = new Set<string>();
	return labels.map((label) => {
		let distinct = label;
		for (let n = 2; taken.has(distinct); n++) distinct = `${label} #${n}`;
		taken.add(distinct);
		return distinct;
	});
}

/**
 * A setting `/keeper` manages: one entry per setting, so more can
 * be added by extending the table below. Values persist in
 * `<agent dir>/pi-keeper.json`. `kind` says how it is set: a
 * toggle (`on|off`), one of fixed choices, or a duration.
 */
export type FlowSetting = {
	/** Argument name: `/keeper <key> <value>`. */
	readonly key: string;
	/** The panel's left column: what the setting is, without its value. */
	name(): string;
	/** Selector line and headless listing, with the current value. */
	label(): string;
	/** What the setting does; shown in the selector and the headless listing. */
	readonly summary: string;
} & (
	| {
			readonly kind: "toggle";
			value(): boolean;
			/** Persist and apply the value; an error message when it failed. */
			set(value: boolean, ctx: ExtensionContext): string | undefined;
	  }
	| {
			readonly kind: "choice";
			readonly choices: readonly string[];
			value(): string;
			/** True while the value is the built-in default, so choosing that same value still saves it. */
			unsaved?(): boolean;
			set(value: string, ctx: ExtensionContext): string | undefined;
	  }
	| {
			readonly kind: "duration";
			/** Offered by completions and the selector, in the form the user may type (`5m`). */
			readonly presets: readonly string[];
			/** Accepted range, ms; typing anything outside it is an error, not a clamp. */
			readonly min: number;
			readonly max: number;
			value(): number;
			set(value: number, ctx: ExtensionContext): string | undefined;
	  }
);

/** What can be typed after the key, for completions and usage lines. */
export function settingValues(setting: FlowSetting): readonly string[] {
	return setting.kind === "toggle" ? ["on", "off"] : setting.kind === "choice" ? setting.choices : setting.presets;
}

/** The usage text after the key: `<on|off>`, `<idle|always|badge>`, `<duration, e.g. 90s, 5m, 2m30s>`. */
export function settingUsage(setting: FlowSetting): string {
	return setting.kind === "duration"
		? `<duration: ${formatDuration(setting.min)} to ${formatDuration(setting.max)}, e.g. 90s, 5m, 2m30s>`
		: `<${settingValues(setting).join("|")}>`;
}

/** The mode flash's panel choices, and the one nearest to a value that was hand-edited into the file. */
export const MODE_FLASH_CHOICES = ["off", "1s", "2s", "3s", "5s"] as const;

export function modeFlashChoice(secs: number): string {
	if (secs <= 0) return "off";
	return MODE_FLASH_CHOICES.slice(1).reduce((best, choice) =>
		Math.abs(Number.parseFloat(choice) - secs) < Math.abs(Number.parseFloat(best) - secs) ? choice : best,
	);
}

/** Whether pi-shell-highlight's highlighter is registered now (read at each use, so a later load counts). */
export const highlighterLoaded = (): boolean => commandHighlighter() !== undefined;

/**
 * The `/keeper` panel's tabs. Every setting of `flowSettings` appears in
 * exactly one section, in the order listed here; the headless listing and the
 * completions stay flat (and keep the array's order).
 */
export function flowSections(): { id: string; label: string; groups: { label: string; keys: readonly string[] }[] }[] {
	return [
		{
			id: "settings",
			label: "Settings",
			groups: [
				{ label: "Project approvals", keys: ["project-command-approvals", "project-read-approvals", "project-exact-commands"] },
				{ label: "Dialog & mode line", keys: ["command-colors", "mode-flash", "mode-status", "mode-working-row"] },
			],
		},
		{
			id: "subagents",
			label: "Subagents",
			groups: [
				{
					label: "",
					keys: [
						"subagents-follow-auto",
						"background-asks",
						"background-auto-fallback",
						"subagent-thinking",
						"background-ask-popup",
						"background-ask-timeout",
					],
				},
			],
		},
	];
}

/** The value a setting shows: on/off, the choice, or the duration. */
export function flowSettingText(setting: FlowSetting): string {
	if (setting.kind === "toggle") return setting.value() ? "on" : "off";
	if (setting.kind === "duration") return formatDuration(setting.value());
	return setting.value();
}
