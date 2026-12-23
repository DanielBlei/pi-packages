/** Functions of the extension that need no session state. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, Key, type KeyId } from "@earendil-works/pi-tui";
import { MODES } from "../modes/table.ts";
import { verbatimKey } from "../rules/calls.ts";
import { parseVerbatim, verbatimRuleFor } from "../project-rules/parse.ts";
import type { RelayResult } from "../remote-relay.ts";
import { isDialogLocked, withDialogLock } from "../dialog-lock.ts";
import type { UiRelay } from "../ui-relay.ts";
import { type AttentionLabel, attentionSequence } from "../attention.ts";
import type { AskUI, ToolCallBlock } from "./shared.ts";

/** Ring the terminal (BEL + desktop notification) when a dialog needs the user. TUI only; fixed label text. */
export function attention(ctx: ExtensionContext, label: AttentionLabel): void {
	if (ctx.mode !== "tui") return;
	const sequence = attentionSequence(label);
	if (sequence !== "") process.stdout.write(sequence);
}

/** A dialog the user asked for (a command): taken in turn, after any approval already on screen, which it would otherwise replace. */
export function userDialog<T>(ctx: ExtensionContext, open: () => Promise<T>): Promise<T | undefined> {
	if (isDialogLocked()) ctx.ui.notify("An approval is waiting; this opens after it.", "info");
	return withDialogLock(ctx, open, ctx.signal);
}

/** A child's dialogs, relayed to the parent's UI. Every call fails closed: a relay error is an unanswered dialog (reject), notifications are dropped. */
export function relayUi(relay: UiRelay, ctx: ExtensionContext): AskUI {
	return {
		dialog: (title, preview, options, escLabel, recheck) =>
			relay
				.select({ title: title.plain, lines: title.lines, options, preview, escLabel, signal: ctx.signal, recheck })
				.catch(() => undefined),
		input: (title) => relay.input({ title, signal: ctx.signal }).catch(() => undefined),
		notify: (message, type) => {
			try {
				relay.notify(message, type);
			} catch {
				// a dropped notification must not fail the ask
			}
		},
	};
}

/**
 * A session grant has one owner, so that removing it removes it: a subagent hands it to its parent and keeps no
 * copy of its own; the session itself (or a child whose parent can't take it) holds it here.
 */
export function shareGrant(toParent: (() => void) | undefined, keep: () => void): void {
	if (toParent !== undefined) {
		try {
			toParent();
			return;
		} catch {
			// the parent could not take it: hold it here
		}
	}
	keep();
}

/** A `secretCallKey` for /permissions: the tool and command or file, and the mode and directory that tell two apart. */
export function secretCallLabel(key: string): { what: string; where: string } {
	try {
		const [fallback, tool, ...what] = JSON.parse(key) as string[];
		const mode = Object.entries(MODES).find(([, m]) => m.permissions.fallback === fallback)?.[0];
		const dir = what.length > 1 ? `, in ${what[0]}` : "";
		return { what: `${tool} ${what.at(-1) ?? ""}`, where: ` (${mode ?? fallback} mode${dir})` };
	} catch {
		return { what: key, where: "" };
	}
}

let modeKeys: readonly KeyId[] = [Key.ctrlShift("m"), Key.alt("m")];

/** The keys bound to cycle the mode (keeper/shortcuts.ts sets them once at load, from `modeShortcuts`). */
export function setModeShortcutKeys(keys: readonly string[]): void {
	modeKeys = keys as readonly KeyId[];
}

/** The keys the mode shortcuts use, matched inside custom UI that replaces pi's editor. */
export const isModeShortcut = (data: string): boolean => modeKeys.some((key) => matchesKey(data, key));

export function deny(reason: string, terminate = false): ToolCallBlock {
	return { block: true, reason, terminate };
}

/** Why a background ask got no answer, as a clause for relaylessChildDeny. */
export function unansweredClause(result: RelayResult): string {
	if (result.decision === "cancelled") return "the ask to the parent's user was cancelled";
	if (result.reason === "timeout") return "the parent's user did not answer in time";
	if (result.reason === "error") return "the parent could not be reached";
	if (result.reason === "no-ui") return "the parent session has no interactive user";
	if (result.reason === "asks-turned-off") return "background asks were turned off in the parent session";
	if (result.reason === "request-size") return "the request is too large to send to the parent";
	return "the parent session has ended";
}

/** The exact command text for a project `BashExact(...)` rule, when the file can hold it (no control characters); undefined otherwise. */
export function projectVerbatimOf(command: string): string | undefined {
	const key = verbatimKey(command);
	const parsed = parseVerbatim(verbatimRuleFor(key));
	return parsed === undefined || "error" in parsed ? undefined : key;
}

/** True when the input is an unlocked bash call object with a command. */
export function rewritableBashInput(input: unknown): boolean {
	const command = (input as { command?: unknown } | undefined)?.command;
	return typeof command === "string" && Object.isExtensible(input);
}
