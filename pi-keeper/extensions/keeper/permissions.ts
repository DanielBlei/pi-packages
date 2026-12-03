/** The entries of /permissions. */

import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { patternString } from "../rules/why.ts";
import { RULES_FILE, parsePattern } from "../project-rules/parse.ts";
import { removeRule, saveRules } from "../project-rules/store.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { patternText } from "./shared.ts";
import { secretCallLabel } from "./pure.ts";
import { type PermissionEntry, LISTS } from "./settings-values.ts";
import type { ProjectRulesState, GrantedState, RunState } from "./state.ts";
import type { LoadedRules } from "../project-rules/store.ts";
import type { ProjectState } from "./shared.ts";

export interface PermissionsDeps {
	projectRulesState: Pick<ProjectRulesState, "ignoredKey" | "state">;
	grantState: GrantedState;
	runState: Pick<RunState, "commandGrant">;
	keyOf: (loaded: LoadedRules) => string;
	allowActive: (loaded: LoadedRules) => boolean;
	syncProject: (ctx: { cwd: string }) => ProjectState;
	syncGrants: () => void;
	refreshStatus: (ctx: ExtensionContext) => void;
}

export function createPermissions({
	projectRulesState,
	grantState,
	runState,
	keyOf,
	allowActive,
	syncProject,
	syncGrants,
	refreshStatus,
}: PermissionsDeps) {
	function permissionEntries(ctx: ExtensionContext): PermissionEntry[] {
		const entries: PermissionEntry[] = [];
		for (const exact of [false, true]) {
			for (const tokens of [...(exact ? grantState.grants.exact : grantState.grants.prefixes)]) {
				entries.push({
					label: `[session] ${patternText({ tokens, exact })}`,
					remove: () => grantState.grants.removePattern(tokens, exact),
				});
			}
		}
		for (const key of [...grantState.grants.verbatim]) {
			entries.push({
				label: `[session] exact command: ${sanitizeForTerminal(key.length > 100 ? `${key.slice(0, 100)}\u2026` : key)}`,
				...(key.length > 100 ? { detail: `[session] exact command: ${key}` } : {}),
				remove: () => grantState.grants.removeVerbatim(key),
			});
		}
		if (runState.commandGrant !== undefined) {
			const grant = runState.commandGrant;
			for (const rule of [...grant.rules]) {
				entries.push({
					label: `[command /${grant.name}] ${patternString(rule.tokens, rule.exact)} (this run only)`,
					remove: () => {
						grant.rules = grant.rules.filter((r) => r !== rule);
					},
				});
			}
		}
		if (grantState.edits) {
			entries.push({
				label: "[session] edits in the working directory allowed (default mode)",
				remove: () => {
					grantState.edits = false;
					syncGrants();
					refreshStatus(ctx);
				},
			});
		}
		for (const dir of [...grantState.grants.outsideReadDirs]) {
			entries.push({
				label: `[session] reads from ${sanitizeForTerminal(dir)}/ allowed`,
				remove: () => {
					grantState.grants.removeReadDir(dir);
					syncGrants();
				},
			});
		}
		for (const host of [...grantState.grants.fetchHosts]) {
			entries.push({
				label: `[session] fetches from ${sanitizeForTerminal(host)} allowed`,
				remove: () => {
					grantState.grants.removeFetchHost(host);
					syncGrants();
				},
			});
		}
		for (const key of [...grantState.grants.secretCalls]) {
			const { what, where } = secretCallLabel(key);
			const shown = sanitizeForTerminal(what);
			entries.push({
				label: `[session] secret allowed for: ${shown.length > 120 ? `${shown.slice(0, 120)}\u2026` : shown}${sanitizeForTerminal(where)}`,
				...(shown.length > 120 ? { detail: `[session] secret allowed for: ${what}${where}` } : {}),
				remove: () => {
					grantState.grants.removeSecretCall(key);
					syncGrants();
				},
			});
		}
		for (const dir of [...grantState.grants.runDirs]) {
			entries.push({
				label: `[session] work in ${sanitizeForTerminal(dir)}/ allowed`,
				remove: () => {
					grantState.grants.removeRunDir(dir);
					syncGrants();
				},
			});
		}
		for (const repo of [...grantState.grants.gitRepos]) {
			entries.push({
				label: `[session] git in ${sanitizeForTerminal(repo)}/ allowed`,
				remove: () => {
					grantState.grants.removeGitRepo(repo);
					syncGrants();
				},
			});
		}
		for (const key of [...grantState.grants.tools]) {
			entries.push({
				label: `[session] ${sanitizeForTerminal(key)} allowed`,
				remove: () => {
					grantState.grants.removeTool(key);
					syncGrants();
				},
			});
		}
		if (grantState.grants.loopGlobs) {
			entries.push({
				label: "[session] Loops over globs: allowed this session",
				remove: () => {
					grantState.grants.revokeLoopGlobs();
					syncGrants();
				},
			});
		}
		if (grantState.grants.pythonWhile) {
			entries.push({
				label: "[session] Python while loops: allowed this session",
				remove: () => {
					grantState.grants.revokePythonWhile();
					syncGrants();
				},
			});
		}
		if (grantState.grants.outsideReadsAllowed) {
			entries.push({
				label: "[session] reads outside the working directory allowed",
				remove: () => {
					grantState.grants.revokeOutsideReads();
					syncGrants();
				},
			});
		}
		const { loaded } = syncProject(ctx);
		const state = allowActive(loaded) ? "" : projectRulesState.ignoredKey === keyOf(loaded) ? " (ignored)" : " (awaiting review)";
		for (const rule of loaded.rules.fetchHosts) {
			entries.push({
				label: `[project allow] ${sanitizeForTerminal(rule.text)} (curl/wget GETs)${state}`,
				remove: () => {
					const result = removeRule(ctx.cwd, getAgentDir(), "allow", rule.text, allowActive(loaded) ? loaded.hash : undefined);
					projectRulesState.state = undefined;
					if (!result.removed) ctx.ui.notify(`${rule.text} is no longer in ${RULES_FILE}`, "warning");
				},
			});
		}
		for (const [list, rules] of [
			["allow", loaded.rules.allowTools],
			["ask", loaded.rules.askTools],
			["deny", loaded.rules.denyTools],
		] as const) {
			for (const rule of rules) {
				entries.push({
					label: `[project ${list}] ${sanitizeForTerminal(rule.text)} (tool)${list === "allow" ? state : ""}`,
					remove: () => {
						const result = removeRule(ctx.cwd, getAgentDir(), list, rule.text, allowActive(loaded) ? loaded.hash : undefined);
						projectRulesState.state = undefined;
						if (!result.removed) ctx.ui.notify(`${rule.text} is no longer in ${RULES_FILE}`, "warning");
					},
				});
			}
		}
		for (const rule of loaded.rules.allowVerbatim) {
			entries.push({
				label: `[project allow] ${sanitizeForTerminal(rule.text)} (exact text)${state}`,
				remove: () => {
					const result = removeRule(ctx.cwd, getAgentDir(), "allow", rule.text, allowActive(loaded) ? loaded.hash : undefined);
					projectRulesState.state = undefined;
					if (!result.removed) ctx.ui.notify(`${rule.text} is no longer in ${RULES_FILE}`, "warning");
				},
			});
		}
		for (const rule of loaded.rules.readDirs) {
			entries.push({
				label: `[project allow] ${rule.text} (reads; secrets still ask)${state}`,
				remove: () => {
					const result = removeRule(ctx.cwd, getAgentDir(), "allow", rule.text, allowActive(loaded) ? loaded.hash : undefined);
					projectRulesState.state = undefined;
					if (!result.removed) ctx.ui.notify(`${rule.text} is no longer in ${RULES_FILE}`, "warning");
				},
			});
		}
		for (const list of LISTS) {
			for (const rule of loaded.rules[list]) {
				entries.push({
					label: `[project ${list}] ${rule.text}${list === "allow" ? state : ""}`,
					remove: () => {
						const result = removeRule(ctx.cwd, getAgentDir(), list, rule.text, allowActive(loaded) ? loaded.hash : undefined);
						projectRulesState.state = undefined;
						if (!result.removed) ctx.ui.notify(`${rule.text} is no longer in ${RULES_FILE}`, "warning");
						else if (!result.trusted)
							ctx.ui.notify(
								`Removed from ${RULES_FILE}. The file holds unreviewed rules, so its allow rules will be reviewed again.`,
								"warning",
							);
					},
				});
			}
		}
		return entries;
	}

	/** `/permissions add <allow|ask|deny> <pattern>`: validate, then save to the project file. */
	function addPermission(rest: string, ctx: ExtensionContext): void {
		const [listWord, ...words] = rest.trim().split(/\s+/);
		const list = LISTS.find((l) => l === listWord);
		if (list === undefined || words.length === 0) {
			ctx.ui.notify("Usage: /permissions add <allow|ask|deny> <pattern>, e.g. /permissions add deny git push *", "error");
			return;
		}
		const parsed = parsePattern(words.join(" "), list);
		if ("error" in parsed) {
			ctx.ui.notify(sanitizeForTerminal(`Not added: ${parsed.error}`), "error");
			return;
		}
		const { loaded } = syncProject(ctx);
		try {
			const saved = saveRules(ctx.cwd, getAgentDir(), list, [parsed.text], allowActive(loaded) ? loaded.hash : undefined);
			projectRulesState.state = undefined;
			const exactNote = parsed.exact ? " (matches only this exact command; end with ` *` for a prefix)" : "";
			const trustNote = saved.trusted || list !== "allow" ? "" : "\nThe file holds unreviewed rules, so allow rules stay under review.";
			ctx.ui.notify(
				sanitizeForTerminal(
					saved.added.length === 0
						? `Already in ${RULES_FILE}: ${parsed.text}`
						: `Added to ${RULES_FILE} ${list}: ${parsed.text}${exactNote}${trustNote}`,
				),
				saved.trusted || list !== "allow" ? "info" : "warning",
			);
		} catch (error) {
			ctx.ui.notify(
				sanitizeForTerminal(`Could not save to ${RULES_FILE}: ${error instanceof Error ? error.message : String(error)}`),
				"error",
			);
		}
	}

	return { permissionEntries, addPermission };
}
