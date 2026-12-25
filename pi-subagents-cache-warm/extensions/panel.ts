// The `/subagents-cache-warm-config` panel: one row per setting, Enter or Space cycles
// its value, Esc closes. pi-tui's SettingsList does the rows, the aligned
// value column and the keys; this adds a title and a footer that says what
// was saved. Every value is re-read after a change, so a value the caller
// could not apply snaps back to what is in effect.

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { SettingsList, truncateToWidth, type SettingItem, type SettingsListTheme } from "@earendil-works/pi-tui";

export interface PanelRow {
	id: string;
	label: string;
	description: string;
	values: string[];
}

export interface PanelResult {
	message: string;
	warning?: boolean;
}

export interface PanelOptions {
	rows: () => PanelRow[];
	currentValue: (id: string) => string;
	apply: (id: string, value: string) => PanelResult;
}

function listTheme(theme: Theme): SettingsListTheme {
	return {
		label: (text, selected) => (selected ? theme.bold(theme.fg("text", text)) : theme.fg("text", text)),
		value: (text, selected) => (selected ? theme.bold(theme.fg("accent", text)) : theme.fg("accent", text)),
		description: (text) => theme.fg("muted", text),
		cursor: theme.fg("accent", "> "),
		hint: (text) => theme.fg("dim", text),
	};
}

/** Open the panel in the terminal UI; resolves when it closes. Other hosts get nothing. */
export async function settingsPanel(ctx: ExtensionContext, title: string, options: PanelOptions): Promise<void> {
	await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		let notice: PanelResult | undefined;
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			done();
		};
		const rows = options.rows();
		const items: SettingItem[] = rows.map((row) => ({
			id: row.id,
			label: row.label,
			description: row.description,
			currentValue: options.currentValue(row.id),
			values: row.values,
		}));
		const list = new SettingsList(
			items,
			items.length,
			listTheme(theme),
			(id, value) => {
				notice = options.apply(id, value);
				for (const row of rows) list.updateValue(row.id, options.currentValue(row.id));
				tui.requestRender();
			},
			close,
			{ enableSearch: false },
		);
		return {
			render(width: number): string[] {
				const w = Math.max(1, Math.floor(width));
				const rule = theme.fg("dim", "─".repeat(w));
				const footer =
					notice === undefined
						? theme.fg("dim", "  Saved as soon as you change a value.")
						: `  ${notice.warning ? theme.fg("warning", notice.message) : theme.fg("success", notice.message)}`;
				return [truncateToWidth(`  ${theme.bold(theme.fg("text", title))}`, w), rule, ...list.render(w), rule, truncateToWidth(footer, w)];
			},
			invalidate(): void {
				list.invalidate();
			},
			handleInput(data: string): void {
				list.handleInput(data);
				tui.requestRender();
			},
		};
	});
}
