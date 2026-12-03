/** Events of a tool call: judging it, and following what it creates. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ToolCall } from "../rules/calls.ts";
import { tempIdentity } from "../bash/places.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { deny } from "./pure.ts";
import type { GrantedState, CallsState } from "./state.ts";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { ToolCallBlock } from "./shared.ts";

export interface CallEventsDeps {
	pi: ExtensionAPI;
	grantState: Pick<GrantedState, "grants">;
	callsState: Pick<CallsState, "running" | "creating">;
	syncGrants: () => void;
	rememberTempEntries: (call: ToolCall, ctx: ExtensionContext, toolCallId: string) => void;
	rememberRunning: (call: ToolCall, ctx: ExtensionContext, toolCallId: string) => void;
	judgeToolCall: (event: ToolCallEvent, ctx: ExtensionContext) => Promise<ToolCallBlock | undefined>;
}

export function registerCallEvents({
	pi,
	grantState,
	callsState,
	syncGrants,
	rememberTempEntries,
	rememberRunning,
	judgeToolCall,
}: CallEventsDeps) {
	for (const event of ["tool_execution_end", "tool_result"] as const)
		(pi.on as (name: string, fn: (e: { toolCallId: string }) => undefined) => void)(
			event,
			(e) => void callsState.running.delete(e.toolCallId),
		);

	pi.on("turn_end", () => callsState.running.clear());

	// a call that was blocked or aborted never ran and gets no tool_result: drop what it was going to create,
	// unless another call still waiting names it too. After a tool_result there is nothing left to do here.
	pi.on("tool_execution_end", (event) => {
		const names = callsState.creating.get(event.toolCallId);
		if (names === undefined) return;
		callsState.creating.delete(event.toolCallId);
		const waiting = new Set([...callsState.creating.values()].flat());
		// a bare name is unsettled; one bound to a file by an earlier call stays
		for (const name of names)
			if (!waiting.has(name) && grantState.grants.tempEntries.includes(name)) grantState.grants.settleTempEntry(name, undefined);
		syncGrants();
	});

	// once it has run: bind each entry to the file it made, so a later file of the same name is not the session's
	pi.on("tool_result", (event) => {
		const names = callsState.creating.get(event.toolCallId);
		if (names === undefined) return undefined;
		callsState.creating.delete(event.toolCallId);
		for (const name of names) grantState.grants.settleTempEntry(name, tempIdentity(name));
		syncGrants();
		return undefined;
	});

	pi.on("tool_call", async (event, ctx) => {
		try {
			// what the model asked for, before an approval locks or rewrites the input
			const asked: ToolCall = { toolName: event.toolName, input: { ...(event.input as object) } };
			const verdict = await judgeToolCall(event, ctx);
			// the call has not run yet, so what it creates is still absent
			if (verdict === undefined) {
				rememberTempEntries(asked, ctx, event.toolCallId);
				rememberRunning(asked, ctx, event.toolCallId);
			}
			return verdict;
		} catch (error) {
			// an abort (Esc) is not a judgement failure: pi reports it as before
			if (ctx.signal?.aborted) throw error;
			const detail = error instanceof Error ? error.message : String(error);
			if (ctx.hasUI) ctx.ui.notify(sanitizeForTerminal(`pi-keeper could not check a call: ${detail}`), "warning");
			return deny("pi-keeper could not judge this call; it was blocked. Do not retry it.");
		}
	});
}
