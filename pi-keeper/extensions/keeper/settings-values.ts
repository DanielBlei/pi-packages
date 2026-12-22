/** What a /keeper setting is, and the values it takes. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RuleList } from "../project-rules/parse.ts";
import { commandHighlighter } from "../shell-highlight-bridge.ts";
import { formatDuration } from "../config.ts";

export const LISTS: readonly RuleList[] = ["allow", "ask", "deny"];

/** One line of /permissions: a rule or flag, and what removing it does. */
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

/** A setting `/keeper` manages (the table is flowSettings in flow-settings.ts); values persist in `<agent dir>/pi-keeper.json`. */
export type FlowSetting = {
	readonly key: string;
	name(): string;
	/** Selector line and headless listing, with the current value. */
	label(): string;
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
			/** Keys typed as text (`ctrl+shift+m, alt+m`); `presets` are examples. */
			readonly kind: "keys";
			readonly presets: readonly string[];
			/** The keys, comma-separated. */
			value(): string;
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
	if (setting.kind === "keys") return "<keys, e.g. ctrl+shift+m,alt+m | f6 | default>";
	return setting.kind === "duration"
		? `<duration: ${formatDuration(setting.min)} to ${formatDuration(setting.max)}, e.g. 90s, 5m, 2m30s>`
		: `<${settingValues(setting).join("|")}>`;
}

/** The mode flash's panel choices. */
export const MODE_FLASH_CHOICES = ["off", "1s", "2s", "3s", "5s"] as const;

/** The choice nearest to a value that was hand-edited into the file. */
export function modeFlashChoice(secs: number): string {
	if (secs <= 0) return "off";
	return MODE_FLASH_CHOICES.slice(1).reduce((best, choice) =>
		Math.abs(Number.parseFloat(choice) - secs) < Math.abs(Number.parseFloat(best) - secs) ? choice : best,
	);
}

/** The panel's choices for the Agentic settings; the file takes other values within the bounds in config.ts. */
export const AGENTIC_WAIT_CHOICES = ["off", "15s", "30s", "1m", "2m", "5m", "10m"] as const;
export const AGENTIC_ROW_CHOICES = ["off", "2", "3", "5", "10"] as const;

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
				{ label: "Dialog & mode line", keys: ["command-colors", "mode-flash", "mode-status", "mode-working-row", "mode-shortcuts"] },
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
		{
			id: "agentic",
			label: "Agentic",
			groups: [{ label: "", keys: ["agentic-ask-timeout", "agentic-blocks-in-a-row"] }],
		},
	];
}

export function flowSettingText(setting: FlowSetting): string {
	if (setting.kind === "toggle") return setting.value() ? "on" : "off";
	if (setting.kind === "duration") return formatDuration(setting.value());
	return setting.value();
}
