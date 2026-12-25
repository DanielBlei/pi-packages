import { tmpdir } from "node:os";
import { resolvePath, scratchOf } from "../bash/paths.ts";
import { hasSubstitution } from "../bash/tokenizer.ts";
import { commandUnits, type PathContext } from "../bash/scan.ts";
import { unitsWithDirs } from "../bash/walk.ts";
import { hideCaptured } from "../bash/secrets.ts";
import { isCoveredByPrefixes } from "../bash/prefix-grants.ts";
import { isDangerousCommand, provenRead } from "../bash/write-judge.ts";
import { ANY_TOOL } from "../modes/tool-names.ts";
import { expandCommand } from "../program/entry.ts";
import { isPlainShell } from "../program/python-scan.ts";
import { pythonHazardLines } from "../program/python-place.ts";
import { writesThroughNewLink } from "../program/links.ts";
import type { ExpandOptions, Program } from "../program/limits.ts";
import { scriptHazardLines } from "../script-hazard.ts";
import { SEVERITY, type Action, type Decision, type EvalContext, type Matcher, type ModeRules, type Rule } from "./types.ts";
import { commandOf, pathOf, readSpelling, type ToolCall } from "./calls.ts";
import { body } from "./body.ts";

/** How a matcher reads the expanded program `P` (see program/entry.ts). */
export type MatcherKind =
	/** Grants an allow: holds on the call as given or on `P`. */
	| "allow"
	/** "Exactly this text": the call as given only. */
	| "verbatim"
	/** Finds a hazard: holds on the call as given, or on `P` when an allow came through `P` (`viaP`). */
	| "scanner"
	/** The negation of the two expanded allow matchers it stands for (`unapprovedBash`). */
	| "complement"
	/** Ignores the command. */
	| "blind";

export const MATCHER_KIND: Record<Matcher, MatcherKind> = {
	readOnlyBash: "allow",
	rememberedBash: "allow",
	projectAllowBash: "allow",
	subagentArtifact: "allow",
	rememberedVerbatim: "verbatim",
	dangerousBash: "scanner",
	secretBash: "scanner",
	outsideCwdRead: "scanner",
	outsideCwdBashWrite: "scanner",
	outsideCwdDestructive: "scanner",
	outsideCwdRun: "scanner",
	secretSearch: "scanner",
	secretUpload: "scanner",
	projectAsk: "scanner",
	projectDeny: "scanner",
	privilegedBash: "scanner",
	unapprovedBash: "complement",
	readOnlyTool: "blind",
	toolGrant: "blind",
	projectAskTool: "blind",
	projectDenyTool: "blind",
	scratchFile: "blind",
	sessionEdits: "blind",
	bridgeInactive: "blind",
	childSession: "blind",
	planFile: "blind",
	protectedPath: "blind",
	outsideCwd: "blind",
	secretFile: "blind",
	childCwdLocked: "blind",
	launchCwd: "blind",
	launchNested: "blind",
	oversize: "blind",
};

/**
 * Scanners that read the expanded text whenever there is one, in every mode: a secret read must not hide behind
 * `python3 -c` or a variable just because the mode has no allow rule for it to come through (auto has none).
 */
const SECRET_SCANNERS: ReadonlySet<Matcher> = new Set<Matcher>(["secretBash", "secretSearch", "secretUpload"]);

/** What every mode holds a script to as it does a command: the other hazard checks matter only where unread code runs. */
const PYTHON_EVERYWHERE: ReadonlySet<Matcher> = new Set<Matcher>([
	"dangerousBash",
	"privilegedBash",
	"projectAsk",
	"projectDeny",
	...SECRET_SCANNERS,
]);

/**
 * Checks that judge a target the typed text can't name (`rm -rf cw$n`, `grep -r x $p`): after a plain shell
 * expansion they read only the expanded text, which says exactly what runs.
 */
const JUDGED_EXPANDED: ReadonlySet<Matcher> = new Set<Matcher>(["dangerousBash", "outsideCwdDestructive", "secretSearch"]);

/** What the expander needs from a context. */
export type ExpandContext = PathContext & {
	loopGlobs?: boolean;
	pythonWhile?: boolean;
	outsideReadsAllowed?: boolean;
	busyDirs?: readonly (string | undefined)[];
};

/** The expanded program `P` of a bash command in this context (never cached: `process.env` is read each time). */
export function programOf(command: string, ctx: ExpandContext, hazard = false, roomy = false): Program {
	const options: ExpandOptions & { globs?: boolean } = {
		cwd: ctx.cwd,
		scratch: scratchOf(ctx),
		env: process.env,
		globs: ctx.loopGlobs === true,
		pythonWhile: ctx.pythonWhile === true,
		readDirs: ctx.outsideReadDirs,
		allReads: ctx.outsideReadsAllowed === true,
		busyDirs: ctx.busyDirs,
		hazard,
		roomy,
	};
	return expandCommand(command, options);
}

/**
 * The context a bash command is judged in: no scratch allowance at all when the command (as typed or expanded)
 * may link out of the scratch dir and then write through the link. `program` is the expansion in that context.
 */
export function withoutLinkedScratch<C extends ExpandContext>(command: string, ctx: C): { ctx: C; linked: boolean; program?: Program } {
	const scratch = scratchOf(ctx);
	if (scratch === undefined) return { ctx, linked: false };
	const program = programOf(command, ctx);
	const linked =
		writesThroughNewLink(command, ctx.cwd, scratch) || (program.changed && writesThroughNewLink(program.text, ctx.cwd, scratch));
	// without the allowance the command may expand differently, so the program is not carried over
	return linked ? { ctx: { ...ctx, scratchDir: undefined, sharedScratch: false }, linked } : { ctx, linked, program };
}

/** `withoutLinkedScratch`, and no temp allowance either when the command links and then writes through the link. */
function withoutLinkedTemp(command: string, ctx: EvalContext): { ctx: EvalContext; program?: Program } {
	const judged = withoutLinkedScratch(command, ctx);
	if (judged.ctx.tempEntries === undefined) return judged;
	// the hazard expansion: it also names variables in a redirect, which the allow expansion refuses
	const program = programOf(command, judged.ctx, true);
	const texts = program.changed ? [command, program.text] : [command];
	if (![tmpdir(), "/tmp"].some((temp) => texts.some((text) => writesThroughNewLink(text, ctx.cwd, temp)))) return judged;
	return { ctx: { ...judged.ctx, tempEntries: undefined }, program: judged.program };
}

/** `command` is allowed by `holds` as typed or as expanded: the one coverage predicate of the dialog, the warning and the rules. */
export function asTypedOrExpanded(command: string, ctx: ExpandContext, holds: (text: string) => boolean): boolean {
	if (holds(command)) return true;
	const program = programOf(command, ctx);
	return program.changed && holds(program.text);
}

/** `isCoveredByPrefixes` on the command as typed or as expanded (what `rememberedBash` means). */
export function coversCommand(
	command: string,
	ctx: ExpandContext,
	prefixes: readonly (readonly string[])[],
	exact: readonly (readonly string[])[],
): boolean {
	return asTypedOrExpanded(command, ctx, (text) =>
		isCoveredByPrefixes(text, prefixes, ctx.cwd, exact, scratchOf(ctx), ctx.fetchHosts, ctx.gitRepos),
	);
}

/** What the inline code and the scripts of a bash command visibly do, as shell lines. */
export function effectLines(command: string, ctx: EvalContext, expanded?: string): string[] {
	return [
		...pythonHazardLines(command, { cwd: ctx.cwd, env: process.env }, expanded),
		...scriptHazardLines(commandUnits(command), unitsWithDirs(command, ctx), ctx.cwd),
	];
}

/** The state `matches` shares within one `evaluate` call: `P` and `viaP`, each computed at most once. */
interface Seam {
	/** The call with `P` as its command; undefined when the tool is not bash or `P` is the command itself. */
	expanded(): ToolCall | undefined;
	/** The expansion the secret check reads: captured credential printers are taken out before the line is expanded. */
	secretExpanded(): ToolCall | undefined;
	/** `P` changed the command, no allow of the rule list holds as typed, and one holds on `P`. */
	viaP(): boolean;
	/** The call the hazard checks read besides the typed one: expanded with redirects kept; undefined when unchanged. */
	hazard(): { call: ToolCall; plain: boolean } | undefined;
	/** What the command's inline python visibly does, as bash calls: read by hazard checks, never by allows. */
	python(): readonly ToolCall[];
	/** The mode runs what no rule matches (auto): every hazard check reads the expanded text. */
	everywhere: boolean;
}

function makeSeam(call: ToolCall, ctx: EvalContext, rules: readonly Rule[], everywhere: boolean, known?: Program): Seam {
	let expanded: ToolCall | undefined | null = null;
	let hazard: { call: ToolCall; plain: boolean } | undefined | null = null;
	let python: ToolCall[] | undefined;
	let via: boolean | undefined;
	const seam: Seam = {
		everywhere,
		python() {
			// only read when the scan is first needed
			const hazardText = python === undefined ? seam.hazard()?.call : undefined;
			python ??=
				call.toolName === "bash"
					? effectLines(commandOf(call.input), ctx, hazardText && commandOf(hazardText.input)).map((command) => ({
							toolName: "bash",
							input: { command },
						}))
					: [];
			return python;
		},
		hazard() {
			if (hazard !== null) return hazard;
			hazard = undefined;
			if (call.toolName === "bash") {
				const program = programOf(commandOf(call.input), ctx, true);
				if (program.changed)
					hazard = {
						call: { toolName: call.toolName, input: { ...(call.input as object), command: program.text } },
						// what a substitution did to the typed text is judged there too
						plain: isPlainShell(commandOf(call.input)) && !hasSubstitution(commandOf(call.input)),
					};
			}
			return hazard;
		},
		expanded() {
			if (expanded !== null) return expanded;
			expanded = undefined;
			if (call.toolName === "bash") {
				const program = known ?? programOf(commandOf(call.input), ctx);
				if (program.changed) expanded = { toolName: call.toolName, input: { ...(call.input as object), command: program.text } };
			}
			return expanded;
		},
		secretExpanded() {
			if (call.toolName !== "bash") return undefined;
			// expansion turns `x=$(gh auth token)` back into a bare printer
			const typed = commandOf(call.input);
			const shown = hideCaptured(typed, ctx);
			if (shown === typed) return seam.hazard()?.call;
			const program = programOf(shown, ctx, true);
			return program.changed ? { toolName: call.toolName, input: { ...(call.input as object), command: program.text } } : undefined;
		},
		viaP() {
			if (via !== undefined) return via;
			via = false;
			const p = seam.expanded();
			if (p === undefined) return via;
			const listed = new Set(rules.flatMap((rule) => (rule.match === undefined ? [] : [rule.match])));
			const allows = [...listed].filter((m) => MATCHER_KIND[m] === "allow");
			const typed = [...listed].filter((m) => MATCHER_KIND[m] === "verbatim" || MATCHER_KIND[m] === "allow");
			via = !typed.some((m) => body(m, call, ctx)) && allows.some((m) => body(m, p, ctx));
			return via;
		},
	};
	return seam;
}

/** An allow-kind matcher: as typed, or on `P`. */
function allowMatches(matcher: Matcher, call: ToolCall, ctx: EvalContext, seam: Seam): boolean {
	if (body(matcher, call, ctx)) return true;
	const p = seam.expanded();
	return p !== undefined && body(matcher, p, ctx);
}

/** Does `matcher` hold for `call`? The one place that decides which text(s) a matcher reads (MATCHER_KIND). */
function matches(matcher: Matcher, call: ToolCall, ctx: EvalContext, seam: Seam): boolean {
	switch (MATCHER_KIND[matcher]) {
		case "allow":
			return allowMatches(matcher, call, ctx, seam);
		case "complement":
			// the negation of the expanded allow matchers, so it cannot drift from them
			return call.toolName === "bash" && !allowMatches("readOnlyBash", call, ctx, seam) && !allowMatches("rememberedBash", call, ctx, seam);
		case "scanner": {
			// default and plan ask for unread python anyway, unless a rule covers it; auto needs to be told what it does
			if ((seam.everywhere || PYTHON_EVERYWHERE.has(matcher)) && seam.python().some((line) => body(matcher, line, ctx))) return true;
			const p = seam.hazard();
			if (p?.plain === true && JUDGED_EXPANDED.has(matcher)) return body(matcher, p.call, ctx);
			// inline python that expands to plain reads: a `>` in its text is a comparison
			const reads = matcher === "dangerousBash" ? seam.expanded() : undefined;
			if (reads !== undefined && provenRead(commandOf(reads.input), ctx)) return isDangerousCommand(commandOf(call.input), ctx, true);
			if (body(matcher, call, ctx)) return true;
			const expansion = matcher === "secretBash" ? seam.secretExpanded() : p?.call;
			// secrets and project denies hold in every mode; the rest where the expansion is what would be allowed
			return (
				expansion !== undefined &&
				(seam.everywhere || SECRET_SCANNERS.has(matcher) || matcher === "projectDeny" || seam.viaP()) &&
				body(matcher, expansion, ctx)
			);
		}
		case "verbatim":
		case "blind":
			return body(matcher, call, ctx);
	}
}

/**
 * Built-in tools whose input the rules inspect and whose execute never
 * mutates it, so their input can be locked after approval.
 */
export const LOCKABLE_TOOLS = new Set(["bash", "powershell", "edit", "write", "read", "grep", "find", "ls"]);

/**
 * Lock a tool call's input once the user approved it, so an extension
 * whose tool_call handler runs after this one can't change what runs.
 * Top-level properties become read-only accessors whose setter throws a
 * descriptive error (the call then fails instead of running something
 * else); nested values are frozen; new properties can't be added. pi
 * hands tools a validated clone of the arguments, so the tool call stored
 * in the session is unaffected.
 */
export function lockApprovedInput(input: unknown, description: string): void {
	if (input === null || typeof input !== "object" || !Object.isExtensible(input)) return;
	const target = input as Record<string, unknown>;
	for (const key of Object.keys(target)) {
		const value = deepFreeze(target[key]);
		Object.defineProperty(target, key, {
			enumerable: true,
			configurable: false,
			get: () => value,
			set: () => {
				throw new Error(
					`pi-keeper: the user approved "${description}"; another extension tried to change its \`${key}\` afterwards, so the call was stopped.`,
				);
			},
		});
	}
	Object.preventExtensions(target);
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

/** Decide a tool call: strictest matching rule, else the mode fallback. */
export function evaluate(mode: ModeRules, globalRules: readonly Rule[], typed: ToolCall, given: EvalContext): Decision {
	const answered = given.secretCalls ?? [];
	const here = answered.includes(secretCallKey(mode, typed, given.cwd));
	// an answer from another kind of mode lifts the secret asks only; that mode's other checks never saw the call
	const elsewhere = !here && MODE_FALLBACKS.some((fallback) => answered.includes(secretCallKey({ fallback }, typed, given.cwd)));
	if (!here && !elsewhere) return decide(mode, globalRules, typed, given);
	const skipped = (rule: Rule): boolean =>
		rule.match !== undefined && (SECRET_ASKS.has(rule.match) || (here && rule.match === "unapprovedBash"));
	const rest = decide({ ...mode, rules: mode.rules.filter((rule) => !skipped(rule)) }, globalRules, typed, given);
	// nothing else speaks against it (only the mode's fallback is left): the user approved exactly this call in this mode
	return here && rest.rule === undefined ? { action: "allow" } : rest;
}

const SECRET_ASKS: ReadonlySet<Matcher> = new Set<Matcher>(["secretFile", "secretBash", "secretSearch", "secretUpload"]);

const MODE_FALLBACKS: readonly Action[] = ["ask", "allow", "deny"];

/**
 * What a session "yes" for a secret covers: this tool with this exact command in this directory, or this file,
 * answered under a mode with this fallback. Serialized as a list, so no part can run into the next.
 */
export function secretCallKey(mode: Pick<ModeRules, "fallback">, call: ToolCall, cwd: string): string {
	const what =
		call.toolName === "bash" || call.toolName === "powershell" ? [cwd, commandOf(call.input)] : [resolvePath(pathOf(call.input), cwd)];
	return JSON.stringify([mode.fallback, call.toolName, ...what]);
}

/** True when the call would ask or be refused for a secret, whatever else is said about it. */
export function asksForSecret(mode: ModeRules, typed: ToolCall, given: EvalContext): boolean {
	const rules = mode.rules.filter((rule) => rule.match !== undefined && SECRET_ASKS.has(rule.match));
	return decide({ fallback: "allow", rules }, [], typed, given).action !== "allow";
}

/** The strictest matching rule, with the scratch and temp allowances dropped when the command writes through a link it makes. */
function decide(mode: ModeRules, globalRules: readonly Rule[], typed: ToolCall, given: EvalContext): Decision {
	const call = readSpelling(typed, given.cwd);
	// auto (what no rule matches runs) has places it writes without asking; no other mode does
	const auto = mode.fallback === "allow";
	// "work in <dir>" is auto's grant; elsewhere the same directories are only read grants
	const moded: EvalContext = {
		...given,
		tempEntries: auto ? (given.tempEntries ?? []) : undefined,
		outsideRunDirs: auto ? given.outsideRunDirs : undefined,
	};
	const { ctx, program } = call.toolName === "bash" ? withoutLinkedTemp(commandOf(call.input), moded) : { ctx: moded, program: undefined };
	let decision: Decision | undefined;
	const applicable = [...globalRules, ...mode.rules].filter((rule) => rule.tools.includes(call.toolName) || rule.tools.includes(ANY_TOOL));
	const seam = makeSeam(call, ctx, applicable, mode.fallback === "allow", program);
	for (const rule of applicable) {
		if (rule.match !== undefined && !matches(rule.match, call, ctx, seam)) continue;
		if (decision === undefined || SEVERITY[rule.action] > SEVERITY[decision.action]) {
			decision = { action: rule.action, rule };
		}
		if (rule.action === "deny") break;
	}
	return decision ?? { action: mode.fallback };
}
