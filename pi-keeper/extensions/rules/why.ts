import { scratchOf, type Scratch } from "../bash/paths.ts";
import { isCoveredByPrefixes } from "../bash/prefix-grants.ts";
import { approvalBreakdown, formatBreakdown, isReadOnlyCommand, type ApprovalBreakdown, type CoverSource } from "../bash/verdict.ts";
import { asTypedOrExpanded, programOf, withoutLinkedScratch, type ExpandContext } from "./evaluate.ts";

/** A named list of allow patterns (session memory, project rules, a workflow command's grants). */
export interface PatternSource {
	label: string;
	prefixes: readonly (readonly string[])[];
	exact: readonly (readonly string[])[];
}

/** `git commit *`, or `npm test (exact)`. */
export function patternString(tokens: readonly string[], exact: boolean): string {
	return exact ? `${tokens.join(" ")} (exact)` : `${tokens.join(" ")} *`;
}

/** Most patterns considered by `coveringPatterns` (it makes one coverage check per pattern). */
const MAX_EXPLAINED_PATTERNS = 40;

/**
 * Which patterns let `command` run without a dialog: a minimal subset of the
 * sources' patterns that still covers it (earlier sources are kept over later
 * ones). Empty when the command is not covered (e.g. it is read-only).
 */
export function coveringPatterns(
	command: string,
	sources: readonly PatternSource[],
	cwd: string,
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	loopGlobs?: boolean,
): Array<{ label: string; tokens: readonly string[]; exact: boolean }> {
	let items = sources.flatMap((s) => [
		...s.prefixes.map((tokens) => ({ label: s.label, tokens, exact: false })),
		...s.exact.map((tokens) => ({ label: s.label, tokens, exact: true })),
	]);
	if (items.length === 0 || items.length > MAX_EXPLAINED_PATTERNS) return [];
	// the same text(s) the rules read: as typed, or as expanded
	const ctx: ExpandContext = {
		cwd,
		...(typeof scratch === "object" ? { scratchDir: scratch.own, sharedScratch: true } : { scratchDir: scratch }),
		fetchHosts,
		gitRepos,
		loopGlobs,
	};
	const covers = (set: typeof items): boolean =>
		asTypedOrExpanded(command, ctx, (text) =>
			set.length === 0
				? isReadOnlyCommand(text, cwd, scratch, fetchHosts, gitRepos)
				: isCoveredByPrefixes(
						text,
						set.filter((i) => !i.exact).map((i) => i.tokens),
						cwd,
						set.filter((i) => i.exact).map((i) => i.tokens),
						scratch,
						fetchHosts,
						gitRepos,
					),
		);
	if (!covers(items)) return [];
	for (let k = items.length - 1; k >= 0; k--) {
		const without = items.filter((_, j) => j !== k);
		if (covers(without)) items = without;
	}
	return items;
}

/**
 * The dialog's "why" lines for a bash command, from the same text the rules judged:
 * `Why: <problem>.` first when the expander refused; when it expanded, the breakdown of
 * `P` with one entry per reason (the first segment and `(+N more)`); else the breakdown
 * of the command as typed.
 */
export function bashWhy(command: string, given: ExpandContext, covered: readonly CoverSource[]): string[] {
	const { ctx, linked } = withoutLinkedScratch(command, given);
	const lines = whyLines(command, ctx, covered);
	return linked
		? [
				"Why: it may write through a link it makes in the scratch dir, so scratch writes are not allowed here.",
				...lines.map((line) => (line.startsWith("Why: ") ? `Also: ${line.slice(5)}` : line)),
			]
		: lines;
}

function whyLines(command: string, ctx: ExpandContext, covered: readonly CoverSource[]): string[] {
	const program = programOf(command, ctx);
	const breakdown = approvalBreakdown(
		program.changed ? program.text : command,
		ctx.cwd,
		covered,
		scratchOf(ctx),
		ctx.fetchHosts,
		ctx.gitRepos,
		ctx,
	);
	if (program.problem === undefined) return program.changed ? formatGrouped(breakdown) : formatBreakdown(breakdown);
	// one block: the problem first, then only the entries that say more than the problem and the generic loop/assignment blocker
	const problem = `${program.problem}.`;
	// a python script that could not be judged is the whole reason its own command asks
	const script = /^`([^`]+)`: python: /.exec(problem)?.[1];
	const needs = breakdown.needs.filter(
		(n) =>
			!GENERIC_BLOCKER.test(n.reason) &&
			`${n.reason}.` !== problem &&
			!(script !== undefined && UNLISTED_PYTHON.test(n.reason) && n.segment.includes(script)),
	);
	const lines = formatBreakdown({ needs, ok: breakdown.ok }).map((line) => (line.startsWith("Why: ") ? `Also: ${line.slice(5)}` : line));
	return [`Why: ${problem}`, ...lines];
}

/** The loop/function and `NAME=…` blockers: they only restate that the command is a loop or an assignment, which the problem already explains. */
const GENERIC_BLOCKER = /^(uses command substitution|uses a shell loop, conditional or function|sets `[^`]*=…`)/;

const UNLISTED_PYTHON = /^`python[\d.]*` isn't on the read-only list$/;

/** `formatBreakdown` with the needs grouped by reason: `wc -l a` (+15 more) instead of 16 entries. */
function formatGrouped(breakdown: ApprovalBreakdown): string[] {
	const groups: { segment: string; reason: string; more: number }[] = [];
	for (const need of breakdown.needs) {
		const group = need.segment === "" ? undefined : groups.find((g) => g.reason === need.reason && g.segment !== "");
		if (group === undefined) groups.push({ segment: need.segment, reason: need.reason, more: 0 });
		else group.more++;
	}
	if (groups.length === 0) return [];
	if (groups.length === 1 && breakdown.ok.length === 0) return [`Why: ${groups[0].reason}.`];
	const needs = groups.map((g) =>
		g.segment === "" ? g.reason : `\`${g.segment}\`${g.more > 0 ? ` (+${g.more} more)` : ""} \u2014 ${g.reason}`,
	);
	const ok = formatBreakdown({ needs: breakdown.needs, ok: breakdown.ok }).slice(1);
	return [`Needs approval: ${needs.join("; ")}`, ...ok];
}
