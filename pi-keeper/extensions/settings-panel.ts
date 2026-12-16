/**
 * The `/keeper` settings panel: the settings from `config.ts` laid out in
 * sections (tabs), one row per setting with the value in an aligned right-hand
 * column.
 *
 * pi-tui's SettingsList does the rows, the columns, the arrow keys and the
 * search — this file adds the tab bar, the footer, and the free-text row for a
 * duration. Enter or Space on a row flips a toggle or cycles a choice; a row
 * without `values` opens a one-line input (Enter accepts, Esc goes back).
 *
 * Every row's value is re-read through `currentValue` after each change, so a
 * value the caller rejects snaps back to what is saved instead of being shown
 * as if it had been applied.
 *
 * Free of pi types beyond the TUI component contract, so it is testable without
 * a session.
 */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	fuzzyFilter,
	getKeybindings,
	Input,
	Key,
	matchesKey,
	SelectList,
	SettingsList,
	truncateToWidth,
	type Component,
	type SelectItem,
	type SettingItem,
	type SettingsListTheme,
} from "@earendil-works/pi-tui";

export interface PanelItem {
	readonly id: string;
	/** Left column: what the setting is. Keep the value out of it. */
	readonly label: string;
	/** Help text under the list while this row is selected. */
	readonly description?: string;
	/** Values Enter/Space cycle through; a row without them opens a text input. */
	readonly values?: readonly string[];
	/** Placeholder of that input. */
	readonly placeholder?: string;
	/** Shown, never changed: Enter does nothing; the description carries the full value. */
	readonly readonly?: boolean;
	/** A long list to choose from, opened by Enter with a filter as you type (a model, say); the value is the item's `value`. */
	readonly pick?: () => readonly SelectItem[];
}

/** A heading and its rows, inside one section. */
export interface PanelGroup {
	readonly label: string;
	readonly items: readonly PanelItem[];
}

export interface PanelSection {
	readonly id: string;
	readonly label: string;
	/** Every row of the section, in order. */
	readonly items: readonly PanelItem[];
	/** When set, the rows are shown under these headings (a blank line between groups; an empty label has no heading). */
	readonly groups?: readonly PanelGroup[];
	/** A text tab instead of rows: these lines, wrapped to the width. */
	readonly text?: (width: number, theme: Theme) => string[];
}

export interface PanelResult {
	readonly message: string;
	readonly error?: boolean;
	/** Close the panel after this change (an action that hands over to the model, say). */
	readonly close?: boolean;
}

export interface PanelOptions {
	/** The value shown in the right column; read again after every change. */
	currentValue(id: string): string;
	apply(id: string, value: string): PanelResult;
	/** The key line under the panel; the /keeper one by default. */
	readonly hints?: string;
}

const HINTS = "  Enter/Space change · Tab/Shift+Tab sections · Esc close";

/** Rows kept on screen; longer sections scroll (SettingsList shows "n/total"). */
const MAX_VISIBLE_ROWS = 10;

/** Heading and spacer rows are list items with these ids; the panel's cursor never rests on them. */
const HEADING_PREFIX = "__heading:";
const SPACER_PREFIX = "__spacer:";
const isDecoration = (id: string): boolean => id.startsWith(HEADING_PREFIX) || id.startsWith(SPACER_PREFIX);

function panelTheme(theme: Theme): SettingsListTheme {
	return {
		label: (text, selected) => (selected ? theme.bold(theme.fg("text", text)) : theme.fg("text", text)),
		value: (text, selected) => (selected ? theme.bold(theme.fg("accent", text)) : theme.fg("muted", text)),
		description: (text) => theme.fg("dim", text),
		cursor: theme.fg("accent", "> "),
		hint: (text) => theme.fg("dim", text),
	};
}

function renderTabs(theme: Theme, sections: readonly PanelSection[], active: number, width: number): string {
	const pieces = sections.map((section, i) =>
		i === active ? theme.bold(theme.fg("text", section.label)) : theme.fg("dim", section.label),
	);
	return truncateToWidth(`  ${pieces.join(theme.fg("dim", " / "))}`, width);
}

/** Tab / Shift+Tab, in the encodings terminals send (CSI Z is Shift+Tab). */
function isNextSection(data: string): boolean {
	return data === "\t" || matchesKey(data, "tab");
}

function isPreviousSection(data: string): boolean {
	return data === "\x1b[Z" || matchesKey(data, "shift+tab");
}

/** One line of text in a submenu row: Enter accepts, Esc backs out without a value. */
function textRow(theme: Theme, placeholder: string, done: (value?: string) => void): Component {
	// deliberately not prefilled with the current value: the row's column already shows it, and a
	// prefilled draft would have to be deleted before a new value can be typed
	const input = new Input({ prompt: "", placeholder, placeholderStyle: (text) => theme.fg("dim", text) });
	input.focused = true;
	return {
		render: (width: number) => input.render(width),
		invalidate: () => input.invalidate(),
		handleInput: (data: string) => {
			if (matchesKey(data, Key.escape)) return done(undefined);
			if (matchesKey(data, Key.enter)) {
				const value = input.getValue().trim();
				return done(value === "" ? undefined : value);
			}
			input.handleInput(data);
		},
	};
}

/** Rows of a picker kept on screen. */
const PICK_ROWS = 10;

/** A filter line over a list: type to narrow it, ↑↓ to move, Enter picks, Esc backs out without a value. */
function pickRow(theme: Theme, items: readonly SelectItem[], done: (value?: string) => void): Component {
	const input = new Input({ prompt: "", placeholder: "type to filter", placeholderStyle: (text) => theme.fg("dim", text) });
	input.focused = true;
	const listTheme = {
		selectedPrefix: (text: string) => theme.fg("accent", text),
		selectedText: (text: string) => theme.bold(theme.fg("accent", text)),
		description: (text: string) => theme.fg("dim", text),
		scrollInfo: (text: string) => theme.fg("dim", text),
		noMatch: (text: string) => theme.fg("dim", text),
	};
	const listOf = (filter: string): SelectList => {
		// every typed word as a plain substring first ("haiku" means haiku); a fuzzy match only when nothing has them
		const words = filter
			.toLowerCase()
			.split(/\s+/)
			.filter((word) => word !== "");
		const text = (item: SelectItem): string => `${item.value} ${item.label}`;
		const plain = items.filter((item) => words.every((word) => text(item).toLowerCase().includes(word)));
		const shown = filter === "" ? [...items] : plain.length > 0 ? plain : fuzzyFilter([...items], filter, text);
		const list = new SelectList(shown, PICK_ROWS, listTheme);
		list.onSelect = (item) => done(item.value);
		list.onCancel = () => done(undefined);
		return list;
	};
	let list = listOf("");
	return {
		render: (width: number) => [...input.render(width), ...list.render(width)],
		invalidate: () => {
			input.invalidate();
			list.invalidate();
		},
		handleInput: (data: string) => {
			const keys = getKeybindings();
			if (
				keys.matches(data, "tui.select.confirm") ||
				keys.matches(data, "tui.select.cancel") ||
				keys.matches(data, "tui.select.up") ||
				keys.matches(data, "tui.select.down") ||
				keys.matches(data, "tui.select.pageUp") ||
				keys.matches(data, "tui.select.pageDown")
			)
				return list.handleInput(data);
			const before = input.getValue();
			input.handleInput(data);
			if (input.getValue() !== before) list = listOf(input.getValue().trim());
		},
	};
}

/**
 * Open the panel and resolve when it closes. A host without a TUI (RPC, print)
 * gets nothing: the caller keeps its own plain-dialog path for those.
 */
export async function settingsPanel(
	ctx: ExtensionContext,
	title: string,
	sections: readonly PanelSection[],
	options: PanelOptions,
): Promise<void> {
	const shown = sections.filter((section) => section.items.length > 0 || section.text !== undefined);
	if (ctx.mode !== "tui" || shown.length === 0) return;

	await ctx.ui.custom<void>((tui, theme, _keybindings, finish) => {
		let active = 0;
		/** A text row is open: Tab must reach the input, not switch sections. */
		let inSubmenu = false;
		let notice: PanelResult | undefined;
		let settled = false;

		const close = (): void => {
			if (settled) return;
			settled = true;
			finish();
		};

		const rowOf = (item: PanelItem): SettingItem => ({
			id: item.id,
			label: item.label,
			...(item.description === undefined ? {} : { description: item.description }),
			currentValue: options.currentValue(item.id),
			...(item.readonly === true
				? {}
				: item.pick !== undefined
					? {
							submenu: (_current: string, done: (value?: string) => void) => {
								inSubmenu = true;
								return pickRow(theme, item.pick?.() ?? [], (value) => {
									inSubmenu = false;
									done(value);
									tui.requestRender();
								});
							},
						}
					: item.values === undefined
						? {
								submenu: (current: string, done: (value?: string) => void) => {
									inSubmenu = true;
									return textRow(theme, item.placeholder ?? "new value", (value) => {
										inSubmenu = false;
										done(value);
										tui.requestRender();
									});
								},
							}
						: { values: [...item.values] }),
		});

		/**
		 * The list's items: the rows, and for a grouped section a heading before each
		 * group and a blank row between groups. Headings and blanks have no values and
		 * no submenu, so Enter does nothing on them; the cursor skips them anyway.
		 */
		const itemsOf = (section: PanelSection): SettingItem[] => {
			if (section.groups === undefined) return section.items.map(rowOf);
			const out: SettingItem[] = [];
			for (const [index, group] of section.groups.entries()) {
				if (index > 0) out.push({ id: `${SPACER_PREFIX}${index}`, label: "", currentValue: "" });
				if (group.label !== "")
					out.push({ id: `${HEADING_PREFIX}${index}`, label: theme.bold(theme.fg("dim", group.label)), currentValue: "" });
				out.push(...group.items.map(rowOf));
			}
			return out;
		};

		const onChange = (id: string, value: string): void => {
			notice = options.apply(id, value);
			if (notice.close === true) return close();
			// a rejected value snaps back: every row shows what is actually saved
			for (const [index, section] of shown.entries()) {
				for (const item of section.items) lists[index]?.updateValue(item.id, options.currentValue(item.id));
			}
			tui.requestRender();
		};

		const listItems = shown.map(itemsOf);
		const lists = shown.map(
			(section, index) =>
				// a grouped section shows every row, headings included: it never scrolls
				new SettingsList(
					listItems[index] ?? [],
					section.groups === undefined
						? Math.min(MAX_VISIBLE_ROWS, Math.max(section.items.length, 1))
						: Math.max(1, listItems[index]?.length ?? 1),
					panelTheme(theme),
					onChange,
					close,
					{ enableSearch: false },
				),
		);

		// A grouped section's cursor is the panel's, so it can step over headings and blanks.
		const selectable = listItems.map((items) => items.filter((item) => !isDecoration(item.id)).map((item) => item.id));
		const cursor = shown.map((section, index) => (section.groups === undefined ? undefined : selectable[index]?.[0]));
		const hints = options.hints ?? HINTS;
		for (const [index, id] of cursor.entries()) if (id !== undefined) lists[index]?.selectItem(id);

		/** Up/Down on a grouped section; true when the key was handled here (page keys are swallowed). */
		const moveCursor = (data: string): boolean => {
			const current = cursor[active];
			if (current === undefined) return false;
			const keys = getKeybindings();
			const ids = selectable[active] ?? [];
			const up = keys.matches(data, "tui.select.up");
			const down = keys.matches(data, "tui.select.down");
			if (!up && !down) return keys.matches(data, "tui.select.pageUp") || keys.matches(data, "tui.select.pageDown");
			const at = ids.indexOf(current);
			const next = ids[(at + (down ? 1 : -1) + ids.length) % ids.length];
			if (next !== undefined) {
				cursor[active] = next;
				lists[active]?.selectItem(next);
			}
			return true;
		};

		return {
			render(width: number): string[] {
				const w = Math.max(1, Math.floor(width));
				const rule = theme.fg("dim", "─".repeat(w));
				const text = shown[active]?.text;
				const body = text === undefined ? (lists[active]?.render(w) ?? []) : text(w, theme);
				// drop SettingsList's own hint line: the footer below is the single source,
				// and its selected row's description stays (it is the help text).
				// "Esc to cancel" or "escape/ctrl+c to cancel", depending on the pi-tui version.
				// Only SettingsList output has the hint: a text tab (the rule as written, a
				// stats figure, a quoted sentence) may well contain "to cancel", and the
				// search must not eat that line and everything after it.
				const hint = text === undefined ? body.findIndex((line) => /\bto cancel\b/i.test(line)) : -1;
				const rows = hint >= 0 ? body.slice(0, hint) : [...body];
				while (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
				const footer =
					notice === undefined
						? theme.fg("dim", truncateToWidth(hints, w))
						: truncateToWidth(`  ${notice.error === true ? theme.fg("error", notice.message) : theme.fg("success", notice.message)}`, w);
				return [
					truncateToWidth(`  ${theme.bold(theme.fg("text", title))}`, w),
					rule,
					renderTabs(theme, shown, active, w),
					rule,
					...rows,
					rule,
					footer,
					rule,
				];
			},
			invalidate(): void {
				for (const list of lists) list.invalidate();
			},
			handleInput(data: string): void {
				if (!inSubmenu && isNextSection(data)) {
					active = (active + 1) % shown.length;
					tui.requestRender();
					return;
				}
				if (!inSubmenu && isPreviousSection(data)) {
					active = (active - 1 + shown.length) % shown.length;
					tui.requestRender();
					return;
				}
				if (!inSubmenu && moveCursor(data)) {
					tui.requestRender();
					return;
				}
				// a text tab has no rows: Esc still closes
				if (shown[active]?.text !== undefined) {
					if (matchesKey(data, Key.escape)) close();
					return;
				}
				lists[active]?.handleInput(data);
				tui.requestRender();
			},
		};
	});
}
