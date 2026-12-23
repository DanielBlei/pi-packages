import { MAX_COMMAND_LENGTH, type Scratch, type Segment } from "./paths.ts";
import { tokenize } from "./tokenizer.ts";
import { maskForAnalysis } from "./prefix.ts";
import type { Blocker } from "./git-and-flags.ts";
import { urlHost } from "./fetch.ts";
import { isCoveredSegment, normalizeGitSegments, reasonOf, segmentBlocker, segmentDirs, unparseableReason } from "./segment.ts";
import {
	CD_GIT_REASON,
	dataLine,
	gitInOtherRepoAfterCd,
	gitReadsAsPlain,
	hidesHazard,
	readsWhereItLands,
	stripDataFeeds,
	type ReadAccess,
} from "./read-access.ts";

/**
 * Hosts whose fetch grant would make `command` read-only: the hosts of its
 * URLs not yet allowed, kept only when granting them is what removes the
 * ask (a minimal set). [] when no grant helps (it writes, uploads, runs
 * something else, or is read-only already).
 */
export function fetchGrantHosts(
	command: string,
	cwd: string | undefined,
	scratch: Scratch | undefined,
	granted: readonly string[] = [],
): string[] {
	if (isReadOnlyCommand(command, cwd, scratch, granted)) return [];
	const known = new Set(granted.map((h) => h.toLowerCase()));
	let hosts = [...new Set((command.match(/https?:\/\/[^\s'"|;&<>()]+/gi) ?? []).flatMap((url) => urlHost(url) ?? []))].filter(
		(h) => !known.has(h),
	);
	if (hosts.length === 0 || hosts.length > 5) return [];
	if (!isReadOnlyCommand(command, cwd, scratch, [...granted, ...hosts])) return [];
	for (const host of [...hosts]) {
		const without = hosts.filter((h) => h !== host);
		if (isReadOnlyCommand(command, cwd, scratch, [...granted, ...without])) hosts = without;
	}
	return hosts;
}

/** Rules that count as approval, with how the dialog names them ("allowed for this session"). */
export interface CoverSource {
	label: string;
	prefixes: readonly (readonly string[])[];
	exact: readonly (readonly string[])[];
}
export interface ApprovalBreakdown {
	/** Simple commands that still need approval, with why. `segment` is "" when the whole command is the problem (unparseable). */
	needs: { segment: string; reason: string }[];
	/** Simple commands that don't, formatted `` `cmd` (read-only) `` or `` `cmd` (allowed for this session) ``. */
	ok: string[];
}

/** Longest segment text shown in the dialog. */
export const SEGMENT_DISPLAY_LIMIT = 60;

/** A simple command as shell-ish text: words with spaces or metacharacters single-quoted. */
function segmentText(segment: Segment): string {
	const text = segment.argv.map((w) => (w === "" || /[^A-Za-z0-9_@%+=:,./~-]/.test(w) ? `'${w.replace(/'/g, "'\\''")}'` : w)).join(" ");
	return text.length > SEGMENT_DISPLAY_LIMIT ? `${text.slice(0, SEGMENT_DISPLAY_LIMIT - 1)}…` : text;
}

interface ClassifiedSegment {
	segment: Segment;
	blocker?: Blocker;
	/** The blocker's reason, naming the failing write target when that is the problem. */
	reason?: string;
	/** Label of the first source that covers it. */
	coveredBy?: string;
}

/**
 * Per simple command: its blocker (undefined = read-only) and the rule
 * source covering it. The single place read-only / covered logic is
 * combined: readOnlyBlockers, isReadOnlyCommand and approvalBreakdown all
 * use it. `problem` is set for a command that can't be analysed at all.
 */
function classifySegments(
	command: string,
	cwd: string | undefined,
	covered: readonly CoverSource[],
	scratch: Scratch | undefined,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	reads?: ReadAccess,
): { problem?: string; items: ClassifiedSegment[]; changesDirWithGit: boolean } {
	const none = { items: [], changesDirWithGit: false };
	const original = command.trim();
	if (original === "") return none;
	if (original.length > MAX_COMMAND_LENGTH) return { ...none, problem: `is longer than ${MAX_COMMAND_LENGTH} characters` };
	const trimmed = maskForAnalysis(original, scratch);
	let text = trimmed;
	let segments = tokenize(text, scratch);
	// stdin text that is only data: judged without it, and only as a whole read-only line (see dataLine)
	let fed = false;
	if (segments === null) {
		const bare = stripDataFeeds(trimmed);
		const split = bare === undefined ? null : tokenize(bare, scratch);
		if (bare === undefined || split === null || !dataLine(split) || (cwd !== undefined && hidesHazard(bare, { ...reads, cwd })))
			return { ...none, problem: unparseableReason(trimmed) };
		[text, segments, fed] = [bare, split, true];
	}
	if (segments.length === 0) return { ...none, problem: "has no command (only a comment)" };
	// coverage is judged on the git -C normalized form, like isCoveredByPrefixes
	const normalized = normalizeGitSegments(segments, cwd, gitRepos);
	const dirs = segmentDirs(segments, cwd);
	const items = segments.map((segment, k): ClassifiedSegment => {
		const [dir] = dirs[k];
		const blocker = segmentBlocker(segment, cwd, scratch, false, dir, fetchHosts, gitRepos);
		if (blocker === undefined) return { segment };
		const source = covered.find((c) => isCoveredSegment(normalized[k], c.prefixes, cwd, c.exact, scratch, dirs[k], gitRepos));
		return { segment, blocker, reason: reasonOf(blocker, cwd, dir ?? null, scratch), coveredBy: source?.label };
	});
	let changesDirWithGit = gitInOtherRepoAfterCd(segments, normalized, cwd, gitRepos);
	if (reads !== undefined && cwd !== undefined && items.some((item) => item.blocker !== undefined)) {
		// read-only git in a repository this session may read, by `-C` or after a `cd`, is a read (ADR 0004)
		const plain = gitReadsAsPlain(segments, { ...reads, cwd }, scratch);
		const blocked = items.filter(
			(item, k) =>
				item.blocker !== undefined &&
				(plain[k] === item.segment ||
					segmentBlocker(plain[k] as Segment, cwd, scratch, false, dirs[k][0], fetchHosts, gitRepos) !== undefined),
		);
		if (
			blocked.every((item) => item.segment.argv[0] === "cd") &&
			(blocked.length === 0 ? !changesDirWithGit : readsWhereItLands(text, { ...reads, cwd }, scratch))
		) {
			for (const item of items) delete item.blocker;
			changesDirWithGit = false;
		}
	}
	if (fed && (changesDirWithGit || items.some((item) => item.blocker !== undefined)))
		return { ...none, problem: unparseableReason(trimmed) };
	return { items, changesDirWithGit };
}

/**
 * Which simple commands of `command` still need approval and why, and which
 * don't (read-only, or covered by one of `covered`). An unparseable command
 * is one `needs` entry with an empty segment.
 */
export function approvalBreakdown(
	command: string,
	cwd?: string,
	covered: readonly CoverSource[] = [],
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	reads?: ReadAccess,
): ApprovalBreakdown {
	const { problem, items, changesDirWithGit } = classifySegments(command, cwd, covered, scratch, fetchHosts, gitRepos, reads);
	if (problem !== undefined) return { needs: [{ segment: "", reason: problem }], ok: [] };
	const needs: ApprovalBreakdown["needs"] = [];
	const ok: string[] = [];
	for (const { segment, blocker, reason, coveredBy } of items) {
		const text = segmentText(segment);
		if (blocker !== undefined && coveredBy === undefined) {
			const why = reason ?? blocker.reason;
			if (!needs.some((n) => n.segment === text && n.reason === why)) needs.push({ segment: text, reason: why });
		} else {
			const entry = `\`${text}\` (${blocker === undefined ? "read-only" : coveredBy})`;
			if (!ok.includes(entry)) ok.push(entry);
		}
	}
	if (changesDirWithGit) needs.push({ segment: "", reason: CD_GIT_REASON });
	return { needs, ok };
}

/** How many "Already OK" entries are listed before `+N more`. */
const OK_LIMIT = 4;

/**
 * Dialog lines for a breakdown. One simple command (or an unparseable one):
 * `Why: <reason>.` Otherwise `Needs approval:` and `Already OK:` lines.
 */
export function formatBreakdown(breakdown: ApprovalBreakdown): string[] {
	const { needs, ok } = breakdown;
	if (needs.length === 0) return [];
	if (needs.length === 1 && ok.length === 0) return [`Why: ${needs[0].reason}.`];
	const lines = [`Needs approval: ${needs.map((n) => (n.segment === "" ? n.reason : `\`${n.segment}\` \u2014 ${n.reason}`)).join("; ")}`];
	if (ok.length > 0) {
		const shown = ok.slice(0, OK_LIMIT).join(", ");
		lines.push(`Already OK: ${shown}${ok.length > OK_LIMIT ? `, +${ok.length - OK_LIMIT} more` : ""}`);
	}
	return lines;
}

/**
 * Why the command isn't read-only: distinct reasons, at most `limit` (empty when it is read-only). Simple commands
 * `covered` by remembered prefixes are left out. `cwd` enables `cd <dir inside cwd>`, and `reads` a `cd` to any
 * directory that may be read when only reads follow (readsWhereItLands). A `cd` into another repository that is not
 * granted, combined with git, is never read-only.
 */
export function readOnlyBlockers(
	command: string,
	cwd?: string,
	limit = 3,
	covered: readonly (readonly string[])[] = [],
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	reads?: ReadAccess,
): string[] {
	const sources = covered.length === 0 ? [] : [{ label: "covered", prefixes: covered, exact: [] }];
	const { problem, items, changesDirWithGit } = classifySegments(command, cwd, sources, scratch, fetchHosts, gitRepos, reads);
	if (problem !== undefined) return [problem];
	const reasons = new Set<string>();
	for (const { blocker, reason, coveredBy } of items)
		if (blocker !== undefined && coveredBy === undefined) reasons.add(reason ?? blocker.reason);
	if (changesDirWithGit) reasons.add(CD_GIT_REASON);
	return [...reasons].slice(0, limit);
}
export function isReadOnlyCommand(
	command: string,
	cwd?: string,
	scratch?: Scratch,
	fetchHosts?: readonly string[],
	gitRepos?: readonly string[],
	reads?: ReadAccess,
): boolean {
	return readOnlyBlockers(command, cwd, 1, [], scratch, fetchHosts, gitRepos, reads).length === 0;
}
