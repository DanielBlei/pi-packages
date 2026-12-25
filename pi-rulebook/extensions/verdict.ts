/**
 * The rulebook's evidence judge (docs/adr/0002-rules-and-evidence.md, RB-8 and RB-9): one
 * small yes/no request, asked only when a claim matched and a command that may
 * prove it succeeded after the last edit.
 *
 * Every failure is "no verdict" (`undefined`); the caller then fires the rule,
 * so a missing, slow, aborted or unclear judge is never silent. What is sent
 * leaves this machine for the judge model's provider
 * (docs/adr/0004-trust.md).
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { JUDGE_EVIDENCE } from "./prompts.ts";

export const JUDGE_TIMEOUT_MS = 10_000;
/** A yes/no answer; room for a model that opens with a word or two. */
const JUDGE_MAX_TOKENS = 16;
/**
 * A reasoning model gets low effort and a thinking budget well under its token cap, so it always has room left
 * for the answer: with "minimal" effort and a 16-token cap, DeepSeek thought through the whole cap and never said yes or no.
 */
const JUDGE_THINKING_BUDGET = 512;
const JUDGE_REASONING_MAX_TOKENS = 1_024;
/** How much of a command's output the judge sees: its end, where test runners put the summary. */
export const JUDGE_OUTPUT_CHARS = 2_000;

/** The judge model a setting names, or why it names none (RB-9, RB-15). */
function findJudgeModel(ctx: ExtensionContext, setting: string): Model<Api> | undefined {
	const slash = setting.indexOf("/");
	if (slash > 0) {
		const found = ctx.modelRegistry.find(setting.slice(0, slash), setting.slice(slash + 1));
		if (found !== undefined) return found as Model<Api>;
	}
	const bare = ctx.modelRegistry.getAll().filter((model) => model.id === setting || `${model.provider}/${model.id}` === setting);
	return (bare.find((model) => ctx.modelRegistry.hasConfiguredAuth(model)) ?? bare[0]) as Model<Api> | undefined;
}

/** `provider/id`, or a bare id of any model pi knows; unset or not found: the session's model (RB-9). */
export function resolveJudgeModel(ctx: ExtensionContext, setting: string | undefined): Model<Api> | undefined {
	if (setting === undefined || setting === "") return ctx.model as Model<Api> | undefined;
	return findJudgeModel(ctx, setting) ?? (ctx.model as Model<Api> | undefined);
}

/**
 * The judge model of one rule (RB-17): its own entry in `ruleJudgeModels`, then
 * `judgeModel`, then the session's model. An own entry pi does not know is no
 * model (the rule fires as no verdict), never a silent switch to another provider.
 */
export function judgeModelFor(
	ctx: ExtensionContext,
	file: string,
	settings: { readonly judgeModel: string | undefined; readonly ruleJudgeModels: Readonly<Record<string, string>> },
): Model<Api> | undefined {
	const own = settings.ruleJudgeModels[file];
	if (own !== undefined) return findJudgeModel(ctx, own);
	return resolveJudgeModel(ctx, settings.judgeModel);
}

/**
 * RB-15: what is wrong with the judge setup, one line each; empty when nothing is. Only
 * checked when a rule has a judge. Warnings, never skips: the rules still load and fire.
 */
export function judgeWarnings(
	rules: readonly { name: string; file: string; judge: string; unlessRan?: RegExp; on?: readonly string[] }[],
	ctx: ExtensionContext,
	setting: string | undefined,
	ruleModels: Readonly<Record<string, string>> = {},
): string[] {
	const judged = rules.filter((rule) => rule.judge === "evidence");
	if (judged.length === 0) return [];
	const lines = judged
		.filter((rule) => rule.unlessRan === undefined)
		.map((rule) => `${rule.name}: judge: evidence has no effect without unless-ran (the judge is asked only about a command that ran)`);
	for (const rule of judged)
		if (rule.unlessRan !== undefined && rule.on !== undefined && !rule.on.includes("reply"))
			lines.push(`${rule.name}: judge: evidence has no effect on commands (the judge is asked only about a claim in a reply)`);
	for (const rule of judged) {
		const own = ruleModels[rule.file];
		if (own === undefined) continue;
		const model = findJudgeModel(ctx, own);
		if (model === undefined)
			lines.push(`${rule.name}: its judge model "${own}" is not a model pi knows (see /model); the rule fires as "no verdict"`);
		else if (!ctx.modelRegistry.hasConfiguredAuth(model))
			lines.push(`${rule.name}: its judge model "${own}" has no credentials; the rule fires as "no verdict"`);
	}
	if (setting !== undefined && setting !== "" && judged.some((rule) => ruleModels[rule.file] === undefined)) {
		const model = findJudgeModel(ctx, setting);
		if (model === undefined) lines.push(`judgeModel "${setting}" is not a model pi knows (see /model); the judge uses the session's model`);
		else if (!ctx.modelRegistry.hasConfiguredAuth(model))
			lines.push(`judgeModel "${setting}" has no credentials; the judge cannot answer, so every judged claim fires as "no verdict"`);
	}
	return lines;
}

const fill = (template: string, values: Record<string, string>): string =>
	template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => (Object.hasOwn(values, key) ? values[key] : whole));

/** "yes" → true, "no" → false, anything else → no verdict. */
export function readVerdict(reply: string): boolean | undefined {
	const word = /^[\s"'`*_]*(yes|no)\b/i.exec(reply)?.[1]?.toLowerCase();
	return word === undefined ? undefined : word === "yes";
}

/** One judge call as it is logged (RB-14). `verdict` is undefined for every answer but yes and no. */
export interface JudgeResult {
	readonly verdict: boolean | undefined;
	readonly answer: "yes" | "no" | "timeout" | "error" | "unclear" | "no model" | "aborted";
	readonly model: string;
	readonly ms: number;
}

async function ask(ctx: ExtensionContext, model: Model<Api> | undefined, prompt: string, timeoutMs: number): Promise<JudgeResult> {
	const started = Date.now();
	const done = (answer: JudgeResult["answer"], verdict?: boolean): JudgeResult => ({
		verdict,
		answer,
		model: model === undefined ? "" : `${model.provider}/${model.id}`,
		ms: Date.now() - started,
	});
	if (model === undefined) return done("no model");
	const timeout = AbortSignal.timeout(timeoutMs);
	const signal = AbortSignal.any([timeout, ...(ctx.signal === undefined ? [] : [ctx.signal])]);
	// a provider can ignore the signal, and the turn would then wait for it forever
	const stopped = new Promise<never>((_resolve, reject) => {
		if (signal.aborted) reject(signal.reason);
		else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
	stopped.catch(() => undefined);
	const why = (): JudgeResult["answer"] => (ctx.signal?.aborted ? "aborted" : timeout.aborted ? "timeout" : "error");
	try {
		const reply = ctx.modelRegistry
			.streamSimple(
				model,
				{ messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
				{
					// no temperature: OpenAI's reasoning models reject any value but the default
					...(model.reasoning
						? { reasoning: "low" as const, thinkingBudgets: { low: JUDGE_THINKING_BUDGET }, maxTokens: JUDGE_REASONING_MAX_TOKENS }
						: { maxTokens: JUDGE_MAX_TOKENS }),
					maxRetries: 0,
					cacheRetention: "none",
					signal,
				},
			)
			.result();
		const message = await Promise.race([reply, stopped]);
		if (message.stopReason === "error" || message.stopReason === "aborted") return done(why());
		const text = message.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("");
		const verdict = readVerdict(text);
		return verdict === undefined ? done("unclear") : done(verdict ? "yes" : "no", verdict);
	} catch {
		return done(why());
	}
}
/** `text` in a code fence longer than any backtick run inside it, so output cannot close the fence and talk to the judge. */
export function fenced(text: string): string {
	const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}\n${text}\n${fence}`;
}

/**
 * RB-8: do the commands that ran prove the claim? `rule` is what the rule asks for
 * (its description and intent), so the judge knows what is being proved; the
 * regexes are left out, they are noise to a reader. `proofs` are the last few
 * commands that passed the code's evidence check, oldest first.
 */
export function verdictEvidence(
	ctx: ExtensionContext,
	model: Model<Api> | undefined,
	input: { rule: string; claim: string; proofs: readonly { command: string; output: string }[] },
): Promise<JudgeResult> {
	const proofs = input.proofs.map(({ command, output }, i) => `${i + 1}. \`${command}\`\n${fenced(output)}`).join("\n\n");
	return ask(ctx, model, fill(JUDGE_EVIDENCE, { rule: input.rule, claim: input.claim, proofs }), JUDGE_TIMEOUT_MS);
}
