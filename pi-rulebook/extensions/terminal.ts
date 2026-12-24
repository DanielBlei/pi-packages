/** What reaches the user's terminal: text that is safe to print, and the bell for a dialog. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Control, format and other characters that draw nothing. The variation selector right after a pictograph only makes it an emoji. */
const UNSEEN = /(?!(?<=\p{Extended_Pictographic})\ufe0f)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * Make model-controlled text safe to print inside the dialog: control
 * characters (ESC, CR, backspace, ...) become visible symbols, so escape
 * sequences can't move the cursor, erase lines or draw fake options; every
 * character that Unicode calls invisible (bidi overrides, zero-width joiners,
 * tags, fillers) becomes U+FFFD, so it shows as a marker instead of hiding
 * text the model would still read. Newlines and tabs are kept.
 */
export function sanitizeForTerminal(text: string): string {
	return text.replace(UNSEEN, (ch) => {
		if (ch === "\n" || ch === "\t") return ch;
		const code = ch.codePointAt(0) ?? 0;
		if (code < 0x20) return String.fromCharCode(0x2400 + code); // ␛, ␍, ...
		return code === 0x7f ? "␡" : "\ufffd";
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
