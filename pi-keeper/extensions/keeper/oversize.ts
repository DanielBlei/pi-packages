/** What agentic mode blocks because it is too large to check (AGENT-11, docs/adr/0011-agentic-mode.md). */

import { MAX_SCRIPT_BYTES } from "../program/python-scan.ts";
import { MAX_ROOMY_BODIES } from "../program/limits.ts";
import { unreadScript } from "../program/python-place.ts";
import { type ToolCall, commandOf } from "../rules/calls.ts";
import { type ExpandContext, programOf } from "../rules/evaluate.ts";

/** Linux starts no command with a longer argument (MAX_ARG_STRLEN); checking one takes seconds. */
export const MAX_CHECKED_BYTES = 128 * 1024;

const isBash = (call: ToolCall): boolean => call.toolName === "bash";

/** Asked before the rules, which would read all of it. */
export const tooLongToCheck = (call: ToolCall): boolean => isBash(call) && Buffer.byteLength(commandOf(call.input)) > MAX_CHECKED_BYTES;

export const TOO_LONG = `The command is over ${MAX_CHECKED_BYTES / 1024} KB, too long to check.`;

/**
 * A command the rules allow, looked at once more. `tooLarge` says what part of it nobody can check. `unrolled` is the
 * same command with its long loops written out, for the rules to judge.
 */
export function measure(call: ToolCall, ctx: ExpandContext): { tooLarge?: string; unrolled?: string } {
	if (!isBash(call)) return {};
	const command = commandOf(call.input);
	let unrolled: string | undefined;
	if (programOf(command, ctx, true).oversize === true) {
		const program = programOf(command, ctx, true, true);
		if (program.oversize === true) return { tooLarge: `A loop runs more than ${MAX_ROOMY_BODIES} rounds, too many to check.` };
		if (program.changed) unrolled = program.text;
	}
	const place = { cwd: ctx.cwd, env: process.env };
	const script = unreadScript(command, place) ?? (unrolled === undefined ? undefined : unreadScript(unrolled, place));
	if (script !== undefined) {
		const why = script.large ? `is over ${MAX_SCRIPT_BYTES / 1024} KB, too large to check` : "does too much to be checked to its end";
		return { tooLarge: `\`${script.name}\` ${why}.` };
	}
	return { unrolled };
}
