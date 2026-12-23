import {
	isInsideSubagentArtifactDir,
	isOutsideCwd,
	isProtectedPath,
	isSamePath,
	isScratchPath,
	isSecretFile,
	isSubagentArtifactPath,
	scratchOf,
} from "../bash/paths.ts";
import { isPrivilegedCommand } from "../bash/scan.ts";
import { isAutoWritable, isInWorkDir, outsideDestructiveTargets, outsideRunTargets } from "../bash/places.ts";
import { bashWritesInsideArtifactDirs, isDangerousCommand, outsideCwdBashWrites } from "../bash/write-judge.ts";
import { isCoveredByPrefixes } from "../bash/prefix-grants.ts";
import { isOutsideCwdRead, outsideCwdReadPaths } from "../bash/outside-reads.ts";
import { isReadOnlyCommand } from "../bash/verdict.ts";
import { isSecretCommand } from "../bash/secrets.ts";
import { secretSearchHits } from "../bash/search.ts";
import { secretUploads } from "../bash/uploads.ts";
import { SUBAGENT_LAUNCH_TOOL } from "../modes/tool-names.ts";
import { findMatchingRule } from "../project-rules/parse.ts";
import { anyToolRuleMatches, grantableTool } from "../tool-grants.ts";
import type { EvalContext, Matcher } from "./types.ts";
import { commandOf, pathOf, verbatimKey, type ToolCall } from "./calls.ts";

/** Tools that never count as read-only, whatever their annotations claim. */
const NEVER_READ_ONLY_TOOLS = new Set([
	"bash",
	"powershell",
	"edit",
	"write",
	"exit_plan_mode",
	"ask_approval",
	"mcp",
	"mcpScript",
	"subagent",
	SUBAGENT_LAUNCH_TOOL,
]);

/** Tools that front other tools or launch agents: listing the name would allow whatever they are asked to run. */
const NEVER_LISTED_TOOLS = new Set(["mcp", "mcpScript", "subagent", SUBAGENT_LAUNCH_TOOL]);

/**
 * A child's own report in a pi-subagents output dir: allowed in every mode, not
 * "protected" and not "outside the cwd". A secret file name is not a report
 * (like scratchFile): it falls through to the mode's ask or deny.
 *
 * A shell call counts only when *every* write it makes lands in an artifact
 * dir and it deletes nothing (`mkdir -p .../outputs/<id> && echo ok`,
 * `touch .../outputs/<id>/context.md`): a background child has no user to
 * answer an outside-cwd ask, so such a call would otherwise be denied after
 * the ask timeout and the child could never make its own report dir.
 */
function isChildArtifactWrite(call: ToolCall, ctx: EvalContext): boolean {
	if (ctx.child !== true) return false;
	if (call.toolName === "bash" || call.toolName === "powershell") return bashWritesInsideArtifactDirs(commandOf(call.input), ctx);
	const path = pathOf(call.input);
	return (call.toolName === "write" || call.toolName === "edit") && isSubagentArtifactPath(path, ctx) && !isSecretFile(path, ctx);
}

/** One matcher on one call text. Which texts (typed, expanded) a matcher reads is decided by `matches` in evaluate.ts. */
export function body(matcher: Matcher, call: ToolCall, ctx: EvalContext): boolean {
	switch (matcher) {
		// Read-only analysis is bash syntax: powershell never matches it (fail closed)
		case "readOnlyBash":
			return (
				call.toolName === "bash" && isReadOnlyCommand(commandOf(call.input), ctx.cwd, scratchOf(ctx), ctx.fetchHosts, ctx.gitRepos, ctx)
			);
		// Excluding remembered commands keeps a rememberedBash allow from being outranked by this ask (strictest wins).
		// `matches` (evaluate.ts) answers this matcher itself, from the expanded allow matchers
		case "unapprovedBash":
			return call.toolName === "bash" && !body("readOnlyBash", call, ctx) && !body("rememberedBash", call, ctx);
		case "rememberedBash":
			return (
				call.toolName === "bash" &&
				isCoveredByPrefixes(
					commandOf(call.input),
					ctx.remembered,
					ctx.cwd,
					ctx.rememberedExact ?? [],
					scratchOf(ctx),
					ctx.fetchHosts,
					ctx.gitRepos,
				)
			);
		// The whole command, character for character, was approved for the session (default mode only lists this matcher)
		case "rememberedVerbatim":
			return call.toolName === "bash" && ctx.rememberedVerbatim?.includes(verbatimKey(commandOf(call.input))) === true;
		// Persisted allow rules work like remembered prefixes (plus exact
		// rules); only default mode lists this matcher
		case "projectAllowBash": {
			const allow = ctx.project?.allow;
			const grants = ctx.commandGrants;
			const prefixes = [...(allow?.prefixes ?? []), ...(grants?.prefixes ?? [])];
			const exact = [...(allow?.exact ?? []), ...(grants?.exact ?? [])];
			if (call.toolName !== "bash" || (prefixes.length === 0 && exact.length === 0)) return false;
			return isCoveredByPrefixes(
				commandOf(call.input),
				[...ctx.remembered, ...prefixes],
				ctx.cwd,
				[...(ctx.rememberedExact ?? []), ...exact],
				scratchOf(ctx),
				ctx.fetchHosts,
				ctx.gitRepos,
			);
		}
		// A tool that declares itself read-only and not destructive (MCP hints), or that the user listed in pi-keeper.json
		case "readOnlyTool": {
			if (NEVER_READ_ONLY_TOOLS.has(call.toolName)) return false;
			if (ctx.readOnlyTools?.has(call.toolName) === true && !NEVER_LISTED_TOOLS.has(call.toolName)) return true;
			const hints = ctx.annotationsOf?.(call.toolName);
			return hints?.readOnlyHint === true && hints.destructiveHint !== true;
		}
		// The session scratch dir is writable in every mode (secrets still ask)
		case "scratchFile":
			return isScratchPath(pathOf(call.input), ctx) && !isSecretFile(pathOf(call.input), ctx);
		case "sessionEdits":
			return ctx.sessionEdits === true;
		// a rules file that cannot be read or parsed asks for every shell command until it is fixed
		case "projectAsk":
			return ctx.project?.broken !== undefined || findMatchingRule(ctx.project?.ask ?? [], commandOf(call.input)) !== undefined;
		case "projectDeny":
			return findMatchingRule(ctx.project?.deny ?? [], commandOf(call.input)) !== undefined;
		// a non-built-in tool or gateway call whose key was granted for the session or allowed by the project
		case "toolGrant": {
			const grant = grantableTool(call.toolName, call.input, ctx.annotationsOf?.(call.toolName));
			return grant !== undefined && (ctx.toolGrants?.includes(grant.key) === true || ctx.project?.tools?.includes(grant.key) === true);
		}
		case "projectAskTool": {
			return anyToolRuleMatches(ctx.project?.askTools, call.toolName, call.input);
		}
		case "projectDenyTool": {
			return anyToolRuleMatches(ctx.project?.denyTools, call.toolName, call.input);
		}
		case "dangerousBash":
			return isDangerousCommand(commandOf(call.input), ctx);
		case "privilegedBash":
			return isPrivilegedCommand(commandOf(call.input));
		case "bridgeInactive":
			return ctx.subagentBridge !== true;
		case "childSession":
			return ctx.child === true;
		case "subagentArtifact":
			return isChildArtifactWrite(call, ctx);
		case "secretBash":
			return isSecretCommand(commandOf(call.input), ctx);
		case "planFile":
			return ctx.planFile !== undefined && isSamePath(pathOf(call.input), ctx.planFile, ctx.cwd);
		case "protectedPath":
			return (
				isProtectedPath(pathOf(call.input), ctx) &&
				!isChildArtifactWrite(call, ctx) &&
				!(isInsideSubagentArtifactDir(pathOf(call.input), ctx) && isAutoWritable(pathOf(call.input), ctx))
			);
		case "outsideCwd":
			return (
				isOutsideCwd(pathOf(call.input), ctx) &&
				!isChildArtifactWrite(call, ctx) &&
				!isAutoWritable(pathOf(call.input), ctx) &&
				!isInWorkDir(pathOf(call.input), ctx)
			);
		case "outsideCwdRead":
			if (ctx.outsideReadsAllowed === true) return false;
			if (call.toolName === "bash") return outsideCwdReadPaths(commandOf(call.input), ctx).length > 0;
			return isOutsideCwdRead(pathOf(call.input), ctx);
		// a write command naming a literal path outside the cwd (unresolvable targets don't match);
		// a child's artifact-dir writes are exempt (isChildArtifactWrite)
		case "outsideCwdBashWrite":
			return outsideCwdBashWrites(commandOf(call.input), ctx).length > 0 && !isChildArtifactWrite(call, ctx);
		// rm, mv, truncate, find -delete, destructive git aimed outside the cwd; unresolvable targets match too
		case "outsideCwdDestructive":
			return outsideDestructiveTargets(commandOf(call.input), ctx).length > 0;
		// a command that is not read-only, run in a directory outside the project
		case "outsideCwdRun":
			return call.toolName === "bash" && outsideRunTargets(commandOf(call.input), ctx).length > 0;
		// a recursive or hidden-file search over a tree holding a secret file
		case "secretSearch":
			return call.toolName === "bash" && secretSearchHits(commandOf(call.input), ctx).length > 0;
		case "secretUpload":
			return call.toolName === "bash" && secretUploads(commandOf(call.input), ctx).length > 0;
		case "secretFile":
			return isSecretFile(pathOf(call.input), ctx);
		// set by the gate, never by a mode rule
		case "childCwdLocked":
		case "launchCwd":
			return false;
		case "launchNested":
		case "oversize":
			return false;
	}
}
