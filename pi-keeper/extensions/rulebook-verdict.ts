/**
 * The rulebook judge (docs/adr/0010-rulebook.md, RB-8 and RB-9): one small yes/no
 * request to a model, asked only after the regex matched. Named "verdict" so it is
 * not confused with the permission judge (keeper/judge.ts).
 *
 * Every failure is "no verdict" (`undefined`), and the caller then keeps the
 * regex and evidence result: a judge that is missing, slow, aborted or unclear
 * never silences a rule. What is sent leaves this machine for the judge model's
 * provider (docs/adr/0007-trust-boundaries.md).
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { JUDGE_ACT, JUDGE_FIRE } from "./modes/prompts.ts";

export const JUDGE_FIRE_TIMEOUT_MS = 3_000;
export const JUDGE_ACT_TIMEOUT_MS = 6_000;
/** A yes/no answer; room for a model that opens with a word or two. */
const JUDGE_MAX_TOKENS = 16;
/** A reasoning model may think before it answers even when no effort is asked for; it needs room to finish. */
const JUDGE_REASONING_MAX_TOKENS = 1_024;
/** How much text around the sentence, and of a command's output, the judge sees. */
export const JUDGE_CONTEXT_CHARS = 1_200;
export const JUDGE_OUTPUT_CHARS = 2_000;

/** `provider/id`, or a bare id of any model pi knows; unset or not found: the session's model (RB-9). */
export function resolveJudgeModel(ctx: ExtensionContext, setting: string | undefined): Model<Api> | undefined {
	if (setting === undefined || setting === "") return ctx.model as Model<Api> | undefined;
	const slash = setting.indexOf("/");
	if (slash > 0) {
		const found = ctx.modelRegistry.find(setting.slice(0, slash), setting.slice(slash + 1));
		if (found !== undefined) return found as Model<Api>;
	}
	const bare = ctx.modelRegistry.getAll().filter((model) => model.id === setting || `${model.provider}/${model.id}` === setting);
	return (bare.find((model) => ctx.modelRegistry.hasConfiguredAuth(model)) ?? bare[0] ?? ctx.model) as Model<Api> | undefined;
}

const fill = (template: string, values: Record<string, string>): string =>
	template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => (Object.hasOwn(values, key) ? values[key] : whole));

/** "yes" → true, "no" → false, anything else → no verdict. */
export function readVerdict(reply: string): boolean | undefined {
	const word = /^[\s"'`*_]*(yes|no)\b/i.exec(reply)?.[1]?.toLowerCase();
	return word === undefined ? undefined : word === "yes";
}

async function ask(ctx: ExtensionContext, model: Model<Api> | undefined, prompt: string, timeoutMs: number): Promise<boolean | undefined> {
	if (model === undefined) return undefined;
	try {
		const signals = [AbortSignal.timeout(timeoutMs), ...(ctx.signal === undefined ? [] : [ctx.signal])];
		const message = await ctx.modelRegistry
			.streamSimple(
				model,
				{ messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
				{
					// no `reasoning`: a yes/no needs no thinking, and asking for even "minimal" made a
					// reasoning model spend the whole answer budget thinking (stop: length, no verdict)
					maxTokens: model.reasoning ? JUDGE_REASONING_MAX_TOKENS : JUDGE_MAX_TOKENS,
					temperature: 0,
					maxRetries: 0,
					cacheRetention: "none",
					signal: AbortSignal.any(signals),
				},
			)
			.result();
		if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
		const text = message.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("");
		return readVerdict(text);
	} catch {
		return undefined;
	}
}

/** RB-8 `fire`: does this sentence break the rule's intent? */
export function verdictFire(
	ctx: ExtensionContext,
	model: Model<Api> | undefined,
	input: { intent: string; sentence: string; context: string },
): Promise<boolean | undefined> {
	return ask(ctx, model, fill(JUDGE_FIRE, input), JUDGE_FIRE_TIMEOUT_MS);
}

/** RB-8 `act`: do the command and its output back up the claim? */
export function verdictAct(
	ctx: ExtensionContext,
	model: Model<Api> | undefined,
	input: { intent: string; claim: string; command: string; output: string },
): Promise<boolean | undefined> {
	return ask(ctx, model, fill(JUDGE_ACT, input), JUDGE_ACT_TIMEOUT_MS);
}

/** The text around `sentence` in `text`, for the fire judge. */
export function aroundSentence(text: string, sentence: string): string {
	const at = text.lastIndexOf(sentence);
	if (at === -1) return text.slice(-JUDGE_CONTEXT_CHARS);
	const half = Math.floor(JUDGE_CONTEXT_CHARS / 2);
	return text.slice(Math.max(0, at - half), at + sentence.length + half);
}
