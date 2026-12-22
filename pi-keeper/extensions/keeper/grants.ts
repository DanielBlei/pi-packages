/** The session's grants: adding to them, and publishing them. */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isAbsolute } from "node:path";
import type { ChildMode } from "../modes/prompts.ts";
import { verbatimKey } from "../rules/calls.ts";
import { gitRepoRootOf } from "../bash/paths.ts";
import { readGrantDir } from "../bash/outside-reads.ts";
import { parseFetchHost, fetchRuleFor } from "../project-rules/parse.ts";
import { type SessionGitRules, readParentGrants, publishGrants } from "../session-grants.ts";
import { parseGrantKey } from "../tool-grants.ts";
import { findUiRelay } from "../ui-relay.ts";
import type { Pattern } from "./shared.ts";
import { shareGrant } from "./pure.ts";
import { MODES } from "../modes/table.ts";
import type { CrossSessionState, GrantedState, ModeState, PublicationState, RunState } from "./state.ts";

export interface GrantsDeps {
	crossSession: Pick<CrossSessionState, "parentThinking">;
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current">;
	grantState: GrantedState;
	publicationState: PublicationState;
	runState: Pick<RunState, "commandGrant">;
}

export function createGrants({ crossSession, childMode, modeState, grantState, publicationState, runState }: GrantsDeps) {
	/**
	 * The parent session's grants for a child: live through the UI relay in
	 * the parent's process (foreground), else the snapshot the parent publishes
	 * for background children (session-grants.ts); undefined otherwise.
	 */
	function sharedRules(): SessionGitRules | undefined {
		if (childMode === undefined) return undefined;
		try {
			const relay = findUiRelay();
			return relay !== undefined ? relay.sessionRules() : readParentGrants(getAgentDir());
		} catch {
			return undefined;
		}
	}

	/** What a parent relays and publishes to its children. */
	function ownGrants(cwd: string | undefined): SessionGitRules {
		return {
			prefixes: grantState.grants.prefixes,
			exact: grantState.grants.exact,
			edits: grantState.edits,
			outsideReads: grantState.grants.outsideReadsAllowed,
			outsideReadDirs: grantState.grants.outsideReadDirs,
			fetchHosts: grantState.grants.fetchHosts,
			gitRepos: grantState.grants.gitRepos,
			runDirs: grantState.grants.runDirs,
			secretCalls: grantState.grants.secretCalls,
			tempEntries: grantState.grants.tempEntries,
			loopGlobs: grantState.grants.loopGlobs,
			pythonWhile: grantState.grants.pythonWhile,
			tools: grantState.grants.tools,
			...(MODES[modeState.current].unattended === true ? { unattended: true } : {}),
			...(cwd !== undefined ? { cwd } : {}),
			...(crossSession.parentThinking !== undefined ? { thinking: crossSession.parentThinking } : {}),
		};
	}

	/** Parent only: publish this session's grants for its background children when they changed. */
	function syncGrants(): void {
		if (childMode !== undefined || publicationState.sessionId === undefined) return;
		const rules = ownGrants(publicationState.cwd);
		const json = JSON.stringify(rules);
		if (json === publicationState.published) return;
		publishGrants(getAgentDir(), publicationState.sessionId, rules);
		publicationState.published = json;
	}

	/** The running workflow command's grants as prefix/exact token lists. */
	function grantPatterns(): { prefixes: string[][]; exact: string[][] } {
		const rules = runState.commandGrant?.rules ?? [];
		return { prefixes: rules.filter((r) => !r.exact).map((r) => r.tokens), exact: rules.filter((r) => r.exact).map((r) => r.tokens) };
	}

	/**
	 * Add granted read directories (deduplicated). Each one is checked again,
	 * since a child's relay call arrives from outside: "/", the home dir and
	 * its ancestors and missing paths are dropped, and the realpath is stored.
	 */
	function addReadDirs(dirs: readonly string[]): void {
		for (const dir of dirs) {
			if (typeof dir !== "string" || !isAbsolute(dir)) continue;
			const real = readGrantDir(dir, "/");
			if (real !== undefined) grantState.grants.addReadDir(real);
		}
		syncGrants();
	}

	/**
	 * Add granted git repo roots (deduplicated). Each one is resolved again to its repo root (gitRepoRootOf): "/", the
	 * home dir and its ancestors, and paths without a .git are dropped, and the realpath is stored.
	 */
	function addGitRepos(roots: readonly string[]): void {
		for (const root of roots) {
			if (typeof root !== "string" || !isAbsolute(root)) continue;
			const real = gitRepoRootOf(root);
			if (real !== undefined) grantState.grants.addGitRepo(real);
		}
		syncGrants();
	}

	/** Add granted run directories (deduplicated). Checked again like the read dirs: never "/", home or its ancestors. */
	function addRunDirs(dirs: readonly string[]): void {
		for (const dir of dirs) {
			if (typeof dir !== "string" || !isAbsolute(dir)) continue;
			const real = readGrantDir(dir, "/");
			if (real !== undefined) grantState.grants.addRunDir(real);
		}
		syncGrants();
	}

	function addSecretCalls(keys: readonly string[]): void {
		for (const key of keys) if (typeof key === "string") grantState.grants.addSecretCall(key);
		syncGrants();
	}

	/** Add granted fetch hosts (deduplicated). Checked again like addReadDirs: a child's relay call arrives from outside. */
	function addFetchHosts(hosts: readonly string[]): void {
		for (const host of hosts) {
			const parsed = typeof host === "string" ? parseFetchHost(fetchRuleFor(host)) : undefined;
			if (parsed !== undefined && !("error" in parsed)) grantState.grants.addFetchHost(parsed.host);
		}
		syncGrants();
	}

	/** Add a tool grant key (deduplicated). Checked again like addFetchHosts: a child's relay call arrives from outside. */
	function addToolGrant(key: string): void {
		const parsed = typeof key === "string" ? parseGrantKey(key) : undefined;
		if (parsed !== undefined && !("error" in parsed)) grantState.grants.addTool(parsed.key);
		syncGrants();
	}

	function rememberVerbatim(command: string): void {
		const key = verbatimKey(command);
		grantState.grants.addVerbatim(key);
	}

	function rememberForSession(patterns: readonly Pattern[]): void {
		// "… for this session" answered in a child covers the whole pi session:
		// the parent's session list holds it, which the child and its siblings read live.
		const relay = childMode !== undefined ? findUiRelay() : undefined;
		shareGrant(relay === undefined ? undefined : () => relay.rememberSession(patterns), () => {
			for (const p of patterns) {
				grantState.grants.addPattern(p.tokens, p.exact);
			}
			syncGrants();
		});
	}

	return {
		sharedRules,
		ownGrants,
		syncGrants,
		grantPatterns,
		addReadDirs,
		addGitRepos,
		addRunDirs,
		addSecretCalls,
		addFetchHosts,
		addToolGrant,
		rememberVerbatim,
		rememberForSession,
	};
}
