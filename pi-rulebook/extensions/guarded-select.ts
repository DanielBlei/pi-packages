/**
 * A choice that opens on its own, so it can open while the user writes a message. `ctx.ui.select` outside the TUI; in
 * it, Enter is ignored for a moment after the dialog opens and after typing (docs/adr/0004-trust.md, TRUST-7).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const ENTER_GUARD_MS = 500;

/** The chosen option, or undefined on Esc or abort, like `ctx.ui.select`. `title` must be safe to print. */
export async function guardedSelect(
	ctx: ExtensionContext,
	title: string,
	options: string[],
	escLabel: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (ctx.mode !== "tui") return ctx.ui.select(title, options, { signal });
	if (signal.aborted) return undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await ctx.ui.custom<string | undefined>((tui, theme, _keybindings, finish) => {
			let settled = false;
			const done = (result: string | undefined): void => {
				if (settled) return;
				settled = true;
				finish(result);
			};
			onAbort = () => done(undefined);
			signal.addEventListener("abort", onAbort, { once: true });

			let selected = 0;
			// no timer: the time is read when Enter arrives, so a closed or aborted dialog leaves nothing behind
			let enterFrom = performance.now() + ENTER_GUARD_MS;
			let enterIgnored = false;
			const holdEnter = (): void => {
				enterFrom = performance.now() + ENTER_GUARD_MS;
			};
			const move = (delta: number): void => {
				selected = Math.max(0, Math.min(options.length - 1, selected + delta));
				tui.requestRender();
			};

			return {
				render(width: number): string[] {
					const w = Math.max(1, width);
					const wrap = (line: string): string[] => (line === "" ? [""] : wrapTextWithAnsi(line, w));
					const border = theme.fg("accent", "─".repeat(w));
					const head = title
						.replace(/\t/g, "    ")
						.split("\n")
						.flatMap((line) => wrap(line === "" ? "" : ` ${theme.fg("text", line)}`));
					const rows = options.flatMap((option, i) =>
						wrap(i === selected ? `${theme.fg("accent", "> ")}${theme.fg("accent", option)}` : `  ${theme.fg("text", option)}`),
					);
					const hints = enterIgnored
						? ` enter ignored, too soon after opening or typing · press it again · esc ${escLabel}`
						: ` ↑↓ select · enter confirm · esc ${escLabel}`;
					return [border, ...head, "", ...rows, "", theme.fg(enterIgnored ? "warning" : "dim", truncateToWidth(hints, w)), border];
				},
				handleInput(data: string): void {
					if (matchesKey(data, Key.escape)) return done(undefined);
					if (matchesKey(data, Key.enter)) {
						if (performance.now() >= enterFrom) return done(options[selected]);
						// an ignored Enter counts as typing too: a held or repeated Enter never gets through
						holdEnter();
						enterIgnored = true;
						return tui.requestRender();
					}
					if (enterIgnored) {
						enterIgnored = false;
						tui.requestRender();
					}
					if (matchesKey(data, Key.up)) return move(-1);
					if (matchesKey(data, Key.down)) return move(1);
					if ([Key.pageUp, Key.pageDown, Key.home, Key.end].some((key) => matchesKey(data, key))) return;
					// everything else is typing; j and k move too, but they are also letters of a message
					holdEnter();
					if (data === "k") move(-1);
					else if (data === "j") move(1);
				},
				invalidate(): void {},
			};
		});
	} finally {
		if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
	}
}
