/**
 * Leading env assignments that keep a command read-only (a short allowlist of
 * display and locale variables). Any other assignment makes it not read-only.
 */
export const SAFE_ENV_VARS = new Set([
	"LANG",
	"LANGUAGE",
	"NO_COLOR",
	"TERM",
	"FORCE_COLOR",
	"CI",
	"NODE_ENV",
	"RUST_BACKTRACE",
	"TZ",
	"COLUMNS",
	"PAGER",
	"GIT_PAGER",
]);

export const SAFE_ENV_PREFIXES = ["LC_"];

/** Wrappers stripped before matching (they run their argument). */
export const WRAPPERS = new Set(["!", "timeout", "time", "nice", "nohup", "stdbuf", "command", "builtin", "noglob", "xargs"]);

/** Shells whose `-c <script>` argument is analyzed recursively. */
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash", "csh", "tcsh", "mksh", "rbash", "pwsh", "nu"]);

/**
 * Shell reserved words. Never a rememberable root, and a unit whose first word is one is never covered by a
 * remembered prefix: `do python3 x.py` is not `do`. `time` and `!` are not here: they are WRAPPERS, stripped before
 * a rule is matched (`time npm test` is `npm test`).
 */
export const SHELL_RESERVED_WORDS = new Set([
	"{",
	"}",
	"[[",
	"]]",
	"case",
	"coproc",
	"do",
	"done",
	"elif",
	"else",
	"esac",
	"fi",
	"for",
	"function",
	"if",
	"in",
	"select",
	"then",
	"until",
	"while",
]);

/** Words a remembered or project rule may never start with: the reserved words plus the `!` and `time` wrappers. */
export const NEVER_RULE_ROOTS = new Set([...SHELL_RESERVED_WORDS, "!", "time"]);

/**
 * Commands that run arbitrary code: "Yes, and always allow" is never offered for
 * them (a remembered `python` prefix would allow everything).
 */
export const INTERPRETERS = new Set([
	...SHELLS,
	// awk: system(), pipes, `print > file`, getline from a command (busybox runs any applet)
	"awk",
	"gawk",
	"mawk",
	"nawk",
	"busybox",
	// editors and pagers with shell escapes (`:!cmd`, `!cmd`)
	"vim",
	"vi",
	"view",
	"vimdiff",
	"nvim",
	"emacs",
	"nano",
	"pico",
	"ed",
	"ex",
	"less",
	"more",
	// other scripting languages / debuggers
	"lua",
	"luajit",
	"tclsh",
	"expect",
	"Rscript",
	"julia",
	"gdb",
	"python",
	"python3",
	"pypy",
	"node",
	"nodejs",
	"deno",
	"bun",
	"perl",
	"ruby",
	"php",
	"eval",
	"exec",
	"source",
	".",
	"env",
	"npx",
	"bunx",
	"pnpx",
	"ssh",
	"watch",
	"parallel",
	// other language runtimes, REPLs, database and terminal multiplexers
	"tsx",
	"ts-node",
	"uvx",
	"pipx",
	"bundle",
	"powershell",
	"xonsh",
	"ipython",
	"groovy",
	"swift",
	"osascript",
	"dotnet",
	"java",
	"rake",
	"sqlite3",
	"psql",
	"tmux",
	"screen",
]);

/** True for an interpreter, also under a versioned name (`python3.12`, `perl5.36`). */
/** Container and pod subcommands that run any program somewhere else: never a remembered prefix (ADR 0004). */
export function runsElsewhere(name: string, args: readonly string[]): boolean {
	const [sub, next] = args;
	if (name === "kubectl" || name === "oc") return ["exec", "run", "debug", "rsh"].includes(sub ?? "");
	if (name === "docker-compose" || name === "podman-compose") return sub === "run" || sub === "exec";
	if (!["docker", "podman", "nerdctl"].includes(name)) return false;
	const verb = sub === "compose" || sub === "container" ? next : sub;
	return verb === "run" || verb === "exec";
}

export function isInterpreterName(name: string): boolean {
	return INTERPRETERS.has(name) || INTERPRETERS.has(name.replace(/-?[0-9][0-9.]*t?$/, ""));
}

/**
 * Roots whose subcommands name what they do, so removal subcommands are
 * looked for after them (`git rm`, `docker rmi`). Roots listed in
 * COMMAND_ARITY count too. The remembered prefix depth comes from
 * COMMAND_ARITY.
 */
export const MULTI_COMMAND_TOOLS = new Set([
	"git",
	"npm",
	"pnpm",
	"yarn",
	"cargo",
	"go",
	"uv",
	"pip",
	"pip3",
	"poetry",
	"make",
	"just",
	"docker",
	"podman",
	"kubectl",
	"oc",
	"helm",
	"gh",
	"terraform",
	"tofu",
	"systemctl",
	"brew",
	"dnf",
	"apt",
	"mvn",
	"gradle",
	"dotnet",
]);

/** Subcommands that run a named script: the script name joins the prefix. */
export const RUNNER_SUBCOMMANDS = new Set(["run", "exec", "x", "dlx", "run-script"]);

/**
 * Removals always ask: never offered for "Yes, and always allow" and never covered
 * by a remembered prefix, as a root (`rm`) or a subcommand (`git rm`,
 * `docker rm`).
 */
export const NEVER_REMEMBER = new Set(["rm", "rmdir", "unlink", "shred"]);

/**
 * Subcommands that remove things (`git rm`, `docker container rm`,
 * `docker rmi`, `pip uninstall`). Matched in the first subcommand
 * positions, after global flags, so `git -C . rm` is still a removal.
 */
export const REMOVAL_SUBCOMMANDS = new Set(["rm", "rmi", "rmdir", "remove", "uninstall", "prune", "purge"]);

/** rtk subcommands that run the command given in their args (`rtk test cargo test`). */
export const RTK_RUNNERS = new Set(["proxy", "err", "test", "summary"]);

/**
 * rtk subcommands that are 1:1 proxies of the real command of the same name
 * (`rtk git add` runs `git add`; `rtk rewrite` maps `git status` →
 * `rtk git status`), only filtering the output. They canonicalize to the
 * real command. Left out on purpose: rtk-native commands and name
 * collisions (`read`, `test`, `diff`, `log`, `ls`, `find`, `grep`, `err`,
 * `summary`, `json`, `env`, `run`), renames (`lint` = eslint, `next` =
 * next build, `format`), `pnpm` (has rtk-only subcommands such as
 * `typecheck`) and `wget` (own syntax).
 */
export const RTK_PROXY_COMMANDS = new Set([
	"git",
	"gh",
	"glab",
	"gt",
	"aws",
	"psql",
	"npm",
	"npx",
	"docker",
	"kubectl",
	"dotnet",
	"cargo",
	"go",
	"golangci-lint",
	"pip",
	"pytest",
	"ruff",
	"mypy",
	"tsc",
	"rake",
	"rubocop",
	"rspec",
	"jest",
	"vitest",
	"playwright",
	"prisma",
	"curl",
]);

/**
 * rtk global flags that only change how output is displayed (checked with
 * `rtk --help`): `-v`, `-vv`, `-vvv`, `--verbose`, `--ultra-compact`. Any
 * other flag before the subcommand (`--skip-env` sets a child env var) means
 * no canonicalization.
 */
export const RTK_DISPLAY_FLAGS = /^(-v{1,3}|--verbose|--ultra-compact)$/;

/**
 * How many leading tokens identify a command for "Yes, and always allow" (`git`: 2 →
 * `git commit`; `gh`: 3 → `gh pr create`). Longest key wins; a key only
 * appears when its arity differs from its parent's. Commands not listed use
 * their first token only. Adapted from OpenCode's permission/arity.ts (MIT):
 * https://github.com/anomalyco/opencode/blob/219b473e660994ac69a0c5d753ac65da951f3bf8/packages/opencode/src/permission/arity.ts
 * (see NOTICE).
 * Interpreters and removals are refused separately, so they are not listed.
 */
export const COMMAND_ARITY: Record<string, number> = {
	aws: 3,
	az: 3,
	bazel: 2,
	brew: 2,
	cargo: 2,
	"cargo add": 3,
	"cargo run": 3,
	cdk: 2,
	cmake: 2,
	composer: 2,
	consul: 2,
	"consul kv": 3,
	crictl: 2,
	dnf: 2,
	doctl: 3,
	docker: 2,
	"docker builder": 3,
	"docker compose": 3,
	"docker container": 3,
	"docker image": 3,
	"docker network": 3,
	"docker volume": 3,
	dotnet: 2,
	eksctl: 2,
	"eksctl create": 3,
	firebase: 2,
	flyctl: 2,
	gcloud: 3,
	gh: 3,
	git: 2,
	"git config": 3,
	"git remote": 3,
	"git stash": 3,
	glab: 3,
	go: 2,
	gradle: 2,
	apt: 2,
	helm: 2,
	heroku: 2,
	hugo: 2,
	ip: 2,
	"ip addr": 3,
	"ip link": 3,
	"ip netns": 3,
	"ip route": 3,
	just: 2,
	kind: 2,
	"kind create": 3,
	kubectl: 2,
	"kubectl kustomize": 3,
	"kubectl rollout": 3,
	kustomize: 2,
	make: 2,
	mc: 2,
	"mc admin": 3,
	minikube: 2,
	mvn: 2,
	ng: 2,
	npm: 2,
	"npm exec": 3,
	"npm init": 3,
	"npm run": 3,
	"npm view": 3,
	nx: 2,
	oc: 2,
	openssl: 2,
	"openssl req": 3,
	"openssl x509": 3,
	pip: 2,
	pip3: 2,
	pipenv: 2,
	pnpm: 2,
	"pnpm dlx": 3,
	"pnpm exec": 3,
	"pnpm run": 3,
	podman: 2,
	"podman container": 3,
	"podman image": 3,
	poetry: 2,
	"poetry run": 3,
	pulumi: 2,
	"pulumi stack": 3,
	rake: 2,
	rustup: 2,
	serverless: 2,
	skaffold: 2,
	sls: 2,
	sst: 2,
	swift: 2,
	systemctl: 2,
	terraform: 2,
	"terraform workspace": 3,
	tmux: 2,
	tofu: 2,
	turbo: 2,
	ufw: 2,
	uv: 2,
	"uv run": 3,
	vault: 2,
	"vault auth": 3,
	"vault kv": 3,
	vercel: 2,
	volta: 2,
	yarn: 2,
	"yarn dlx": 3,
	"yarn run": 3,
};

/** Privilege escalation — denied in every mode. */
export const PRIVILEGE_COMMANDS = new Set(["sudo", "sudoedit", "su", "runuser", "doas", "pkexec", "run0"]);

/** Commands that execute another command given in their args. */
export const COMMAND_RUNNERS = new Set([
	"xargs",
	"find",
	"fd",
	"parallel",
	"watch",
	"setsid",
	"nohup",
	"exec",
	"eval",
	"script",
	"flock",
	"chroot",
	"unbuffer",
	"env",
	"nice",
	"timeout",
	"stdbuf",
	"time",
	"command",
	"ionice",
	"chronic",
	"taskset",
	"chrt",
	"strace",
	"unshare",
	"nsenter",
	"systemd-run",
]);

/**
 * Runners and launchers whose options take a separate value (`ionice -c 2 cmd`,
 * `ssh -p 22 host cmd`, `busybox sh -c …`): the value words are skipped, and the
 * command starts at any other word. A runner that takes no value option has `[]`.
 */
export const RUNNER_VALUE_OPTIONS: Record<string, string[]> = {
	ionice: ["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"],
	taskset: ["-c", "--cpu-list"],
	chrt: ["-T", "-P", "-D", "--sched-runtime", "--sched-period", "--sched-deadline"],
	strace: ["-a", "-b", "-e", "-E", "-I", "-o", "-O", "-p", "-P", "-s", "-S", "-u", "-X"],
	unshare: ["-R", "--root", "-w", "--wd", "-S", "--setuid", "-G", "--setgid", "--map-user", "--map-group"],
	nsenter: ["-t", "--target", "-S", "--setuid", "-G", "--setgid", "-w", "--wd"],
	"systemd-run": [
		"--unit",
		"-p",
		"--property",
		"--uid",
		"--gid",
		"--description",
		"--slice",
		"--working-directory",
		"--service-type",
		"--on-calendar",
		"--on-active",
		"--on-boot",
		"--timer-property",
	],
	ssh: ["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"],
	chronic: [],
	busybox: [],
};

/** Flags that disarm a safety guard; dangerous on any command. */
export const SAFETY_OFF_FLAGS = new Set(["--no-verify", "--insecure", "--dangerously-skip-permissions", "--yolo", "--no-sandbox"]);
