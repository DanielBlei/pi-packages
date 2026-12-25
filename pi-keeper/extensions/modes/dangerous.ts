import { gitGlobals, type GitGlobals } from "../bash/git-globals.ts";
import { READ_ONLY_KUBECTL_PAIRS } from "./read-only-commands.ts";

/** `exec … rm -r/-f` in a container or pod. */
function execRemoves(args: string[]): boolean {
	if (!args.includes("exec")) return false;
	if (args.some((a, k) => /(^|\/)rm$/.test(a) && args.slice(k + 1).some((b) => /^(-[a-zA-Z]*[rRf]|--(recursive|force)$)/.test(b))))
		return true;
	// inside a script string, a later flag counts up to the end of that `rm`'s own command
	return args.some((a) => /\brm(\s+|[ \t][^;&|\n]*[ \t])(-[a-zA-Z]*[rRf]|--(recursive|force)\b)/.test(a.replace(/\\\n/g, " ")));
}

/** `push`, and what deletes images, volumes or data (`system prune`, `volume rm`, `compose down -v`). */
function isDangerousContainer(args: string[], valueFlags: Parameters<typeof fromSubcommand>[1]): boolean {
	const [first, second] = fromSubcommand(args, valueFlags);
	if (hasAny(fromSubcommand(args, valueFlags).slice(0, 2), ["push"])) return true;
	if (second === "prune" || execRemoves(args)) return true;
	if (first === "volume" && second === "rm") return true;
	return args.includes("compose") && args.includes("down") && hasAny(args, ["-v", "--volumes"]);
}

/** A literal statement that drops or empties data. */
function runsDestructiveSql(args: string[]): boolean {
	return args.some((a) => /\b(DROP\s+(TABLE|DATABASE|SCHEMA|VIEW|INDEX|ROLE|USER)\b|TRUNCATE\s+\S|DELETE\s+FROM\b)/i.test(a));
}

/**
 * Dangerous commands (ask in default and auto). Matched per command unit
 * (after stripping wrappers/env) and inside `sh -c` / `eval` scripts.
 * `args` excludes the root. Accident guard, not a security boundary.
 */
export const DANGEROUS_COMMANDS: Record<string, (args: string[]) => boolean> = {
	git: (args) => isDangerousGit(args),
	npm: (args) =>
		hasAny(args, ["publish", "unpublish", "deprecate"]) ||
		isGlobalInstall(args) ||
		(args[0] === "config" && (args[1] === "set" || args[1] === "delete")),
	pnpm: (args) => hasAny(args, ["publish"]) || isGlobalInstall(args),
	yarn: (args) => hasAny(args, ["publish"]) || (args[0] === "global" && args[1] === "add"),
	cargo: (args) => hasAny(fromSubcommand(args, CARGO_GLOBAL_VALUE_FLAGS, true).slice(0, 1), ["publish", "yank"]),
	gem: (args) => hasAny(fromSubcommand(args, GEM_GLOBAL_VALUE_FLAGS).slice(0, 1), ["push", "yank"]),
	poetry: (args) => hasAny(fromSubcommand(args, POETRY_GLOBAL_VALUE_FLAGS).slice(0, 1), ["publish"]),
	twine: (args) => hasAny(fromSubcommand(args, TWINE_GLOBAL_VALUE_FLAGS).slice(0, 1), ["upload"]),
	docker: (args) => isDangerousContainer(args, DOCKER_GLOBAL_VALUE_FLAGS),
	podman: (args) => isDangerousContainer(args, PODMAN_GLOBAL_VALUE_FLAGS),
	gh: (args) => isDangerousGh(args),
	terraform: (args) => hasAny(args, ["apply", "destroy"]),
	tofu: (args) => hasAny(args, ["apply", "destroy"]),
	terragrunt: (args) => hasAny(args, ["apply", "destroy", "run-all"]),
	pulumi: (args) => hasAny(args, ["up", "destroy"]),
	cdk: (args) => hasAny(args, ["deploy", "destroy"]),
	kubectl: (args) => writesCluster(args) || execRemoves(args),
	oc: (args) => writesCluster(args) || execRemoves(args),
	helm: (args) => hasAny(args, ["install", "upgrade", "uninstall", "delete", "rollback"]),
	aws: (args) => args.some((a) => /^(delete|remove|terminate|destroy)/.test(a) || a === "rm" || a === "rb") || args.includes("--delete"),
	gcloud: (args) => args.some((a) => /^(delete|remove)/.test(a)),
	az: (args) => args.some((a) => /^(delete|remove)/.test(a)),
	ngrok: () => true,
	cloudflared: (args) => args.includes("tunnel"),
	ssh: (args) => args.some((a) => /^-[a-zA-Z]*R/.test(a)),
	nc: (args) => args.some((a) => /^-[a-zA-Z]*[le]/.test(a)),
	ncat: (args) => args.some((a) => /^-[a-zA-Z]*[le]/.test(a)),
	netcat: (args) => args.some((a) => /^-[a-zA-Z]*[le]/.test(a)),
	gsutil: (args) => hasAny(args, ["rm", "rb"]) || (args.includes("rsync") && args.includes("-d")),
	rclone: (args) => hasAny(args, ["sync", "move", "purge", "delete", "deletefile", "rmdir", "rmdirs", "cleanup"]),
	trash: () => true,
	"trash-put": () => true,
	"trash-empty": () => true,
	gio: (args) => args[0] === "trash" || args[0] === "remove",
	shred: () => true,
	dropdb: () => true,
	"redis-cli": (args) => args.some((a) => /^flush(all|db)$/i.test(a)),
	curl: (args) =>
		args.some((a, k) => /^(-X|--request=)DELETE$/i.test(a) || ((a === "-X" || a === "--request") && /^DELETE$/i.test(args[k + 1] ?? ""))),
	psql: (args) => runsDestructiveSql(args),
	mysql: (args) => runsDestructiveSql(args),
	mariadb: (args) => runsDestructiveSql(args),
	sqlite3: (args) => runsDestructiveSql(args),
	pip: (args) => pipChangesMachine(args),
	pip3: (args) => pipChangesMachine(args),
	// `uv pip …`, global flags before `pip` included
	uv: (args) => args.includes("pip") && pipChangesMachine(args.slice(args.indexOf("pip") + 1)),
	// installing or removing a pi extension changes what runs in every later session
	pi: (args) => ["install", "remove", "uninstall", "update"].includes(args[0] ?? ""),
	dd: () => true,
	shutdown: () => true,
	reboot: () => true,
	halt: () => true,
	poweroff: () => true,
	systemctl: (args) => hasAny(args, ["start", "stop", "restart", "enable", "disable", "mask", "kill", "isolate"]),
	chmod: (args) => args.some((a) => a === "--recursive" || /^-[a-zA-Z]*R/.test(a) || /^0?777$/.test(a)),
	chown: (args) => args.some((a) => a === "--recursive" || /^-[a-zA-Z]*R/.test(a)),
	// `crontab -` (and bare `crontab`) installs what stdin says
	crontab: (args) =>
		args.length === 0 || args.includes("-") || args.some((a) => /^-[a-zA-Z]*[re]/.test(a)) || args.some((a) => !a.startsWith("-")),
};

/** Roots matched by prefix (mkfs, mkfs.ext4, ...). */
export const DANGEROUS_ROOT_PREFIXES = ["mkfs"];

/**
 * Wrappers a download-and-run pipe may start with, each with its options or
 * NAME=value words (`env -i`, `nice -n 5`, `timeout 5`, `busybox`), then an optional path.
 */
const RUN_WRAPPERS = String.raw`(?:(?:\S*\/)?(?:env|exec|command|nice|nohup|setsid|stdbuf|ionice|chronic|busybox|time|timeout\s+\S+|xargs)(?:\s+(?:-\S+|[A-Za-z_]\w*=\S*|\d+))*\s+)*`;

/**
 * Raw-string patterns for forms the unit analysis can't see (download and
 * run, substitution as an rm target).
 */
export const DANGEROUS_RAW_PATTERNS: RegExp[] = [
	// curl/wget piped into a shell or interpreter, through wrappers with their options and assignments (`env -i`, `nice -n 5`) and a path
	new RegExp(String.raw`\b(curl|wget)\b[^;&\n]*\|\s*(sudo\s+)?${RUN_WRAPPERS}(?:\S*\/)?(?:ba|z|da|k|a)?sh\b`),
	new RegExp(String.raw`\b(curl|wget)\b[^;&\n]*\|\s*(sudo\s+)?${RUN_WRAPPERS}(?:\S*\/)?(python3?(\.\d+)?|perl|ruby|node|php|deno|bun)\b`),
	// bash <(curl ...) / sh -c "$(curl ...)"
	/<\(\s*(curl|wget)\b/,
	/\$\(\s*(curl|wget)\b/,
	// anything piped into a shell as its script (`… | bash`, `… | sh -s`)
	/\|&?\s*(\S*\/)?(ba|z|da|k|fi)?sh(\s+-[a-zA-Z]+)*\s*($|[;&|)\n])/,
	/\|&?\s*(\S*\/)?(ba|z|da|k|fi)?sh\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*s\b/,
	// shell or source reading a process substitution (`bash <(…)`, `. <(…)`)
	/(^|[\s;&|(])(\S*\/)?((ba|z|da|k|fi)?sh|source|\.)\s+(-[a-zA-Z]+\s+)*<\(/,
	// rm whose target comes from command substitution
	/\brm\b[^;&|\n]*(\$\(|`)/,
];

/** Global options that take a separate value, per tool, placed before the subcommand. */
const DOCKER_GLOBAL_VALUE_FLAGS = new Set([
	"-H",
	"--host",
	"-c",
	"--context",
	"--config",
	"-l",
	"--log-level",
	"--tlscacert",
	"--tlscert",
	"--tlskey",
]);

const PODMAN_GLOBAL_VALUE_FLAGS = new Set([
	"-c",
	"--connection",
	"--url",
	"--identity",
	"--log-level",
	"--root",
	"--runroot",
	"--runtime",
	"--storage-driver",
	"--cgroup-manager",
	"--conmon",
	"--tmpdir",
	"--namespace",
]);

const CARGO_GLOBAL_VALUE_FLAGS = new Set(["-C", "--config", "-Z", "--color"]);

const GEM_GLOBAL_VALUE_FLAGS = new Set(["-C", "--config-file"]);

const POETRY_GLOBAL_VALUE_FLAGS = new Set(["--directory"]);

const TWINE_GLOBAL_VALUE_FLAGS = new Set(["--config-file"]);

/** gh options that take a value; `-R` is accepted before the group and between group and action. */
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "-H", "--hostname"]);

/**
 * The words from the subcommand on: leading options are skipped, and so is the
 * separate value of each option in `valueFlags` (`-H tcp://x`). `--flag=value`
 * is one word. With `skipToolchain`, a leading `+toolchain` word is skipped too.
 */
function fromSubcommand(args: string[], valueFlags: Set<string>, skipToolchain = false): string[] {
	let i = 0;
	while (i < args.length && (args[i].startsWith("-") || (skipToolchain && args[i].startsWith("+")))) {
		i += valueFlags.has(args[i]) ? 2 : 1;
	}
	return args.slice(i);
}

/** The non-option words of a gh command, so the group and action can follow options. */
function ghWords(args: string[]): string[] {
	const words: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (!args[i].startsWith("-")) words.push(args[i]);
		else if (GH_VALUE_FLAGS.has(args[i])) i++;
	}
	return words;
}

const KUBE_WRITE_VERBS = ["apply", "create", "delete", "replace", "patch", "edit", "scale", "drain", "cordon", "rollout", "taint"];

/** A kubectl or oc verb that changes the cluster; `rollout status` and `rollout history` only print. */
function writesCluster(args: string[]): boolean {
	let at = 0;
	while (args[at]?.startsWith("-"))
		at += /^(-n|--namespace|--context|--cluster|--user|--kubeconfig|-s|--server)$/.test(args[at] ?? "") ? 2 : 1;
	if (args[at] === "rollout" && READ_ONLY_KUBECTL_PAIRS.has(`rollout ${args[at + 1] ?? ""}`)) return false;
	return hasAny(args, KUBE_WRITE_VERBS);
}

/** `pip config set`, or an install outside the environment in use (`--user`, `--break-system-packages`, uv's `--system`). */
function pipChangesMachine(args: string[]): boolean {
	if (args[0] === "config") return args[1] === "set" || args[1] === "unset";
	return args.includes("install") && hasAny(args, ["--user", "--break-system-packages", "--system"]);
}

/** `python -m pip …` and `python3.12 -mpip …`: the arguments pip gets, else undefined. */
export function pipModuleArgs(root: string, args: string[]): string[] | undefined {
	if (!/^python(\d+(\.\d+)?)?$/.test(root)) return undefined;
	const at = args.findIndex((a) => a === "-m" || a === "-mpip");
	if (at === -1) return undefined;
	if (args[at] === "-mpip") return args.slice(at + 1);
	return args[at + 1] === "pip" ? args.slice(at + 2) : undefined;
}

function hasAny(args: string[], words: string[]): boolean {
	return args.some((a) => words.includes(a));
}

function isGlobalInstall(args: string[]): boolean {
	return hasAny(args, ["i", "install", "add"]) && hasAny(args, ["-g", "--global"]);
}

/**
 * The letters of a short-option word, up to one that takes the rest of the word as its value (`-nm msg` is `n` and
 * `m`'s value). Empty for a long option or an operand.
 */
function shortFlags(word: string, valueLetters: string): string {
	const letters = /^-([A-Za-z0-9]+)/.exec(word)?.[1] ?? "";
	const end = [...letters].findIndex((letter) => valueLetters.includes(letter));
	return end === -1 ? letters : letters.slice(0, end);
}

/** The words before `--`: after it they are paths. */
function beforePaths(rest: string[]): string[] {
	const end = rest.indexOf("--");
	return end === -1 ? rest : rest.slice(0, end);
}

/** A path that stands for everything: `.`, `./` or `:/`. */
function namesWholeTree(rest: string[]): boolean {
	return rest.some((a) => a === ":/" || /^\.\/*$/.test(a));
}

/** `checkout` and `switch` with `-f`, `--force` or `--discard-changes`. */
function discardsChanges(rest: string[]): boolean {
	return beforePaths(rest).some((a) => a === "--force" || a === "--discard-changes" || shortFlags(a, "bBcC").includes("f"));
}

/** `restore --staged` without `--worktree` puts the index back and leaves the files alone. */
function onlyUnstages(rest: string[]): boolean {
	const flags = beforePaths(rest);
	const has = (long: string, letter: string): boolean => flags.some((a) => a === long || shortFlags(a, "s").includes(letter));
	return has("--staged", "S") && !has("--worktree", "W");
}

const COMMIT_VALUE_FLAGS = new Set([
	"--message",
	"--file",
	"--reuse-message",
	"--reedit-message",
	"--template",
	"--author",
	"--date",
	"--cleanup",
	"--fixup",
	"--squash",
	"--trailer",
	"--pathspec-from-file",
]);

/** `git commit -n` skips the hooks; a `-n` that is the value of another option (`-m -n`) is not the flag. */
function commitSkipsHooks(rest: string[]): boolean {
	const flags = beforePaths(rest);
	for (let i = 0; i < flags.length; i++) {
		const a = flags[i] as string;
		if (COMMIT_VALUE_FLAGS.has(a)) i++;
		const letters = shortFlags(a, "mFcCtuS");
		if (letters.includes("n")) return true;
		// the value letter ends the word, so the next word is its value
		if (/^-[A-Za-z]*[mFcCt]$/.test(a) && a.length === letters.length + 2) i++;
	}
	return false;
}

/** Values that name no program to run. */
const INERT_CONFIG_VALUES = new Set(["", "true", "false", "cat", ":"]);

/** `-c key=value` or `--config-env key=VAR` that makes this one command run a program, or replaces its hooks. */
function setsRunningConfigOnce({ flag, value = "" }: GitGlobals["options"][number]): boolean {
	if (flag !== "-c" && flag !== "--config-env") return false;
	const eq = value.indexOf("=");
	const key = (eq === -1 ? value : value.slice(0, eq)).toLowerCase();
	// git runs no pager without a terminal
	if (key === "core.pager" || !CODE_RUNNING_CONFIG_KEYS.some((pattern) => pattern.test(key))) return false;
	// any other hooks path turns the repository's hooks off; a key without `=` means true
	if (key === "core.hookspath" || flag === "--config-env") return true;
	return eq !== -1 && !INERT_CONFIG_VALUES.has(value.slice(eq + 1));
}

function isDangerousGit(args: string[]): boolean {
	const { at, options } = gitGlobals(args);
	if (options.some(setsRunningConfigOnce)) return true;
	const sub = args[at];
	const rest = args.slice(at + 1);
	switch (sub) {
		case "push":
		case "filter-branch":
		case "filter-repo":
			return true;
		case "reset":
			return rest.includes("--hard");
		case "checkout":
			return namesWholeTree(rest) || discardsChanges(rest);
		case "switch":
			return discardsChanges(rest);
		case "restore":
			return namesWholeTree(rest) && !onlyUnstages(rest);
		case "clean":
			return rest.some((a) => a === "--force" || /^-[a-zA-Z]*f/.test(a));
		case "stash":
			return rest[0] === "drop" || rest[0] === "clear";
		case "reflog":
			return rest[0] === "expire" || rest[0] === "delete";
		case "gc":
			return rest.some((a) => /^--prune=(now|all)$/.test(a));
		case "worktree":
			return rest[0] === "remove";
		case "rebase":
			// finishing or leaving one that has started asks nothing new
			return !hasAny(rest, ["--continue", "--abort", "--skip", "--quit", "--edit-todo", "--show-current-patch"]);
		case "update-ref":
			return hasAny(rest, ["-d", "--delete", "--stdin"]);
		case "commit":
			return rest.includes("--amend") || commitSkipsHooks(rest);
		case "branch": {
			const has = (long: string, letter: string): boolean => rest.some((a) => a === long || shortFlags(a, "u").includes(letter));
			return has("", "D") || (has("--delete", "d") && has("--force", "f"));
		}
		case "remote":
			return rest[0] === "add" || rest[0] === "set-url";
		case "config":
			return (
				(hasAny(rest, ["--global", "--system"]) && !hasAny(rest, ["--get", "--get-all", "--get-regexp", "--list", "-l"])) ||
				setsCodeRunningConfig(rest)
			);
		default:
			return false;
	}
}

/**
 * Git config keys whose value makes git run a program (hooks, fsmonitor, ssh,
 * pager, editor, askpass, aliases, textconv/external diff and diff/merge
 * drivers, filters, credential helpers, includes, upload/receive hooks).
 * Matched on the lower-cased key; `*` stands for a subsection.
 */
const CODE_RUNNING_CONFIG_KEYS: RegExp[] = [
	/^core\.(hookspath|fsmonitor|sshcommand|pager|editor|askpass)$/,
	/^alias\./,
	/^diff\.external$/,
	/^diff\..+\.(textconv|command)$/,
	/^merge\..+\.driver$/,
	/^filter\./,
	/^credential\.(.+\.)?helper$/,
	/^include\.path$/,
	/^includeif\./,
	/^uploadpack\./,
	/^receive\./,
];

/** Config flags whose next word is a value, not the key. */
const CONFIG_VALUE_FLAGS = new Set(["-f", "--file", "--blob", "-t", "--type", "--default", "--comment"]);

/**
 * `git config <key> <value>` (also --add, --replace-all, `set`) for a
 * CODE_RUNNING_CONFIG_KEYS key, at local or worktree scope (--global and
 * --system are dangerous on their own). A key with a `$` can't be checked and
 * counts. Reads, --unset and removals don't.
 */
function setsCodeRunningConfig(rest: string[]): boolean {
	if (
		hasAny(rest, ["--get", "--get-all", "--get-regexp", "--list", "-l", "--unset", "--unset-all", "--remove-section", "--rename-section"])
	)
		return false;
	const words: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--") {
			words.push(...rest.slice(i + 1));
			break;
		}
		if (a.startsWith("-") && a !== "-") {
			if (CONFIG_VALUE_FLAGS.has(a)) i++;
			continue;
		}
		words.push(a);
	}
	if (words[0] === "set") words.shift();
	else if (words[0] === "get" || words[0] === "list" || words[0] === "unset") return false;
	if (words.length < 2) return false;
	const key = words[0].toLowerCase();
	return key.includes("$") || CODE_RUNNING_CONFIG_KEYS.some((pattern) => pattern.test(key));
}

function isDangerousGh(args: string[]): boolean {
	const [group, action] = ghWords(args);
	if (group === "release") return action === "create" || action === "delete" || action === "upload";
	if (group === "pr") return action === "merge" || (action === "review" && hasAny(args, ["--approve", "-a"]));
	if (group === "repo") return hasAny([action ?? ""], ["delete", "edit", "archive", "rename"]);
	if (group === "secret" || group === "variable") return action === "set" || action === "delete";
	if (group === "api") {
		const methodIdx = args.findIndex((a) => a === "-X" || a === "--method");
		if (methodIdx !== -1) return (args[methodIdx + 1] ?? "").toUpperCase() !== "GET";
		const inline = args.find((a) => a.startsWith("--method=") || /^-X[A-Za-z]/.test(a));
		if (inline !== undefined) return !/GET$/i.test(inline);
		// -f/-F/--input default the method to POST
		return args.some((a) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a));
	}
	return false;
}
