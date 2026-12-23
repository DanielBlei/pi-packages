/** What reaches the user's terminal: text that is safe to print, and the bell for a dialog. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Make model-controlled text safe to print inside the dialog: C0/C1
 * control characters (ESC, CR, backspace, ...) become visible symbols, so
 * escape sequences can't move the cursor, erase lines or draw fake
 * options; bidi overrides (Trojan Source) and invisible format characters
 * (zero-width space and joiners, line/paragraph separators, word joiner,
 * BOM) become U+FFFD, so they show as a marker instead of hiding text.
 * Newlines and tabs are kept.
 */
export function sanitizeForTerminal(text: string): string {
	return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f؜‎‏‪-‮⁦-⁩\u200b-\u200d\u2028\u2029\u2060\ufeff]/g, (ch) => {
		const code = ch.charCodeAt(0);
		if (code < 0x20) return String.fromCharCode(0x2400 + code); // ␛, ␍, ...
		if (code === 0x7f) return "␡"; // ␡
		return "�";
	});
}

/** `0` in either turns the bell off; the second is pi-keeper's, for a user who set it there. */
const BELL_ENV = ["PI_RULEBOOK_BELL", "PI_KEEPER_BELL"];
const REVIEW_LABEL = "pi: rules need review";

/** A bell and a desktop notification with a fixed text. Kitty reads OSC 99, most others OSC 777. */
export function ringForReview(ctx: ExtensionContext): void {
	if (ctx.mode !== "tui" || BELL_ENV.some((name) => process.env[name] === "0")) return;
	const notify = process.env.KITTY_WINDOW_ID
		? `\x1b]99;i=1:d=0;pi\x1b\\\x1b]99;i=1:p=body;${REVIEW_LABEL}\x1b\\`
		: `\x1b]777;notify;pi;${REVIEW_LABEL}\x07`;
	process.stdout.write(`\x07${notify}`);
}
