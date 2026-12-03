/**
 * Command and path analysis for pi-keeper.
 *
 * Two directions, deliberately different failure modes:
 *
 * - Read-only detection (`isReadOnlyCommand`) and remembered-prefix
 *   matching FAIL CLOSED: anything that can't be parsed confidently is not
 *   read-only / not covered, so the mode's fallback (ask/deny) applies.
 * - Deny/ask detection (`isPrivilegedCommand`, `isDangerousCommand`,
 *   `isSecretCommand`) must not FAIL OPEN: when the precise tokenizer gives
 *   up (substitution, subshells, redirects), a loose split still finds
 *   commands in command position, and `sh -c` / `eval` scripts are
 *   analyzed recursively. This is an accident guard, not a security
 *   boundary (it can't see inside scripts, aliases, or `make` targets).
 *
 * Tokenizer: quote-aware (single/double quotes, backslash escapes, `#`
 * comments); splits on `;`, `&`, `&&`, `|`, `||`, `|&` and newlines. Rejects
 * (returns null) command substitution, input redirection/heredocs,
 * subshells, unbalanced quotes, and output redirection to anything but the
 * literal /dev/null, an fd duplication (`2>&1`, `2>&-`), or (when a scratch
 * dir is given) a literal absolute path inside it.
 *
 * The code is in bash/. This file re-exports it: scripts/replay.ts loads this
 * path from every tree it compares, older ones included.
 */

export {
	MAX_COMMAND_LENGTH,
	canonicalize,
	gitRepoRootOf,
	realpathLoose,
	expandHome,
	resolvePath,
	scratchOf,
	isKeeperTempPath,
	isSharedScratchPath,
	isInsideScratch,
	isScratchPath,
	isInsideSubagentArtifactDir,
	isSubagentArtifactPath,
	isSubagentOutputPath,
	createScratchDir,
	isSamePath,
	isProtectedPath,
	isOutsideCwd,
	isSecretFile,
	type Segment,
	type SharedScratch,
	type Scratch,
	type TempFs,
	type SecretContext,
} from "./bash/paths.ts";
export { hasSubstitution, escapedInDouble, tokenize, LITERAL_PATH_CHARS } from "./bash/tokenizer.ts";
export { viaRtkToo, maskCommitHeredocs, maskScratchHeredocs } from "./bash/prefix.ts";
export { nestedScripts, commandUnits, isPrivilegedCommand, hasRemoval, type PathContext } from "./bash/scan.ts";
export { launchedCommand } from "./bash/lexer.ts";
export { SECRET_ENV_NAME } from "./bash/tool-blockers.ts";
export { CURL_FETCH_DISQUALIFIERS, urlHost } from "./bash/fetch.ts";
export { crossesRepoBoundary } from "./bash/git-repos.ts";
export { isInTempDir, unitsWithDirs } from "./bash/walk.ts";
export { fetchHost, commandEffects, unparseableReason } from "./bash/segment.ts";
export {
	isAutoWritable,
	tempIdentity,
	outsideRunTargets,
	runGrantDirs,
	isInWorkDir,
	workDirsOf,
	outsideDestructiveTargets,
} from "./bash/places.ts";
export { secretSearchHits, type SearchHit } from "./bash/search.ts";
export { UNCHECKED_TREE, secretUploads } from "./bash/uploads.ts";
export { isSecretCommand } from "./bash/secrets.ts";
export { outsideCwdReadPaths, globDirectory, readGrantDir, isOutsideCwdRead, skillDirsFromPrompt } from "./bash/outside-reads.ts";
export type { ReadAccess } from "./bash/read-access.ts";
export {
	deriveCommandPrefixes,
	scopeSuffix,
	patternLadder,
	exactRuleTokens,
	planCommandPrefixes,
	isRememberablePrefix,
	isRememberableExact,
	isCoveredByPrefixes,
	gitGrantRoots,
	type PatternChoice,
} from "./bash/prefix-grants.ts";
export { isDangerousCommand, bashWritesInsideArtifactDirs, outsideCwdBashWrites, newTempEntries } from "./bash/write-judge.ts";
export {
	fetchGrantHosts,
	SEGMENT_DISPLAY_LIMIT,
	approvalBreakdown,
	formatBreakdown,
	readOnlyBlockers,
	isReadOnlyCommand,
	type CoverSource,
	type ApprovalBreakdown,
} from "./bash/verdict.ts";
