/** Read-only commands, their write flags and their subcommands. */

// ---------------------------------------------------------------------------
// Command analysis lists (used by utils.ts)
// ---------------------------------------------------------------------------

/**
 * Bash commands considered read-only in default and plan modes. Roots with
 * subcommand or flag restrictions are validated further in utils.ts.
 */
export const READ_ONLY_BASH_COMMANDS: string[] = [
	// `crontab -l` only (see segmentBlocker)
	"crontab",
	// File inspection (less/more excluded: interactive `!` shell escapes; they are INTERPRETERS)
	"cat",
	"head",
	"tail",
	"wc",
	"file",
	"stat",
	"diff",
	"cmp",
	"nl",
	// Dumps (`xxd` with an outfile or `-r` is judged in utils.ts)
	"od",
	"xxd",
	// Checksums (print digests; `-c`/`--check` reads file names from a file, see WRITE_FLAGS)
	"sha1sum",
	"sha224sum",
	"sha256sum",
	"sha384sum",
	"sha512sum",
	"md5sum",
	"b2sum",
	"cksum",
	"sum",
	// Text processing (stdout only)
	"sort",
	"uniq",
	"cut",
	"tr",
	"column",
	"jq",
	"sed", // only with a script the analyzer in utils.ts (sedBlocker) fully understands
	// Search
	"find",
	"fd",
	"grep",
	"rg",
	// Paths / directories
	"ls",
	"pwd",
	"tree",
	"du",
	"df",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"cd",
	// Subcommand-checked
	"git",
	"rtk",
	"node",
	"npm",
	"pnpm",
	"yarn",
	// Subcommand-checked service CLIs (query subcommands only; see utils.ts)
	"gh",
	"kubectl",
	"oc",
	"docker",
	"podman",
	// Environment listing (`env` with no command, `printenv [NAME…]`)
	"env",
	"printenv",
	// System info
	"uname",
	"whoami",
	"id",
	"hostname",
	"date",
	"uptime",
	"which",
	"type",
	// Shell builtins with no side effects
	"echo",
	"printf",
	"true",
	"false",
	"test",
	"[",
];

/** Git subcommands that only read (no further arg checks). */
export const READ_ONLY_GIT_SUBCOMMANDS: string[] = [
	"status",
	"log",
	"diff",
	"show",
	"blame",
	"rev-parse",
	"ls-files",
	"ls-tree",
	"cat-file",
	"shortlog",
	"describe",
	"grep",
	"merge-base",
	"rev-list",
	"for-each-ref",
	"name-rev",
];

// Also read-only with arg checks in utils.ts: branch (list forms), tag
// (list forms), remote (-v/show/get-url), stash list/show, reflog [show],
// worktree list, config --get/--list.

/** npm-family subcommands that only read. `run` executes scripts. */
export const READ_ONLY_PACKAGE_SUBCOMMANDS: Record<string, string[]> = {
	npm: ["list", "ls", "outdated", "info", "view"],
	pnpm: ["list", "ls", "outdated", "info", "why"],
	yarn: ["list", "info", "outdated", "why"],
};

/** gh command groups and the subcommands of them that only read (`gh api` is checked on its own). */
export const READ_ONLY_GH_GROUPS = ["pr", "issue", "run", "repo", "release"];

export const READ_ONLY_GH_SUBCOMMANDS = ["view", "list", "diff", "status", "checks"];

/** kubectl subcommands that only query the cluster. */
/** Two-word kubectl and oc subcommands that only print. */
export const READ_ONLY_KUBECTL_PAIRS = new Set(["config current-context", "config get-contexts", "rollout status", "rollout history"]);

export const READ_ONLY_KUBECTL_SUBCOMMANDS = ["get", "describe", "logs", "top", "explain", "version", "api-resources"];

/** docker / podman subcommands that only query the engine. */
export const READ_ONLY_CONTAINER_SUBCOMMANDS = ["ps", "images", "inspect", "logs", "version", "info"];

/**
 * rtk subcommands that only read/filter. `rtk env` is excluded (prints
 * environment secrets). `rtk git|find|rg` follow the native checks.
 */
export const READ_ONLY_RTK_SUBCOMMANDS: string[] = [
	"ls",
	"tree",
	"read",
	"smart",
	"grep",
	"wc",
	"diff",
	"log",
	"json",
	"deps",
	"help",
	"gain",
	"cc-economics",
	"discover",
	"session",
];
