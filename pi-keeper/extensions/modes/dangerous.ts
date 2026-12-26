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
	const words = fromSubcommand(args, valueFlags);
	const [first, second] = words;
	if (hasAny(words.slice(0, 2), ["push"])) return true;
	if (first === "compose" && fromSubcommand(words.slice(1), COMPOSE_VALUE_FLAGS)[0] === "push") return true;
	if (second === "prune" || execRemoves(args)) return true;
	if (first === "volume" && (second === "rm" || second === "remove")) return true;
	if (buildsAndPushes(words)) return true;
	return args.includes("compose") && removesComposeVolumes(args);
}

/** `build --push`, also as `buildx build`, `buildx bake` and `image build`. */
function buildsAndPushes(words: string[]): boolean {
	const [first, ...rest] = words;
	const builds =
		first === "build" || (["buildx", "builder", "image"].includes(first ?? "") && rest.some((a) => a === "build" || a === "bake"));
	return builds && hasAny(words, ["--push", "--push=true"]);
}

function removesComposeVolumes(args: string[]): boolean {
	return args.includes("down") && hasAny(args, ["-v", "--volumes"]);
}

function isDangerousCompose(args: string[]): boolean {
	return removesComposeVolumes(args) || fromSubcommand(args, COMPOSE_VALUE_FLAGS)[0] === "push" || execRemoves(args);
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
export const DANGEROUS_COMMANDS: Record<string, (args: string[], inContainer?: boolean) => boolean> = {
	git: (args, inContainer) => isDangerousGit(args, inContainer),
	npm: (args, inContainer) => isDangerousNodePackage("npm", args, inContainer),
	pnpm: (args, inContainer) => isDangerousNodePackage("pnpm", args, inContainer),
	yarn: (args, inContainer) => isDangerousNodePackage("yarn", args, inContainer),
	cargo: (args, inContainer) => isDangerousCargo(fromSubcommand(args, CARGO_GLOBAL_VALUE_FLAGS, true), inContainer),
	gem: (args, inContainer) => {
		const sub = fromSubcommand(args, GEM_GLOBAL_VALUE_FLAGS)[0] ?? "";
		return sub === "push" || sub === "yank" || (!inContainer && (sub === "install" || sub === "uninstall"));
	},
	poetry: (args) => hasAny(fromSubcommand(args, POETRY_GLOBAL_VALUE_FLAGS).slice(0, 1), ["publish"]),
	twine: (args) => hasAny(fromSubcommand(args, TWINE_GLOBAL_VALUE_FLAGS).slice(0, 1), ["upload"]),
	pipx: (args) => ["install", "uninstall", "uninstall-all"].includes(fromSubcommand(args, NO_VALUE_FLAGS)[0] ?? ""),
	brew: (args) => ["install", "reinstall", "uninstall", "remove", "rm"].includes(fromSubcommand(args, NO_VALUE_FLAGS)[0] ?? ""),
	go: (args) => isDangerousGo(fromSubcommand(args, GO_GLOBAL_VALUE_FLAGS)),
	mvn: (args) => runsMavenDeploy(args),
	mvnw: (args) => runsMavenDeploy(args),
	gradle: (args) => runsGradlePublish(args),
	gradlew: (args) => runsGradlePublish(args),
	docker: (args) => isDangerousContainer(args, DOCKER_GLOBAL_VALUE_FLAGS),
	podman: (args) => isDangerousContainer(args, PODMAN_GLOBAL_VALUE_FLAGS),
	"docker-compose": (args) => isDangerousCompose(args),
	"podman-compose": (args) => isDangerousCompose(args),
	gh: (args) => isDangerousGh(args),
	terraform: (args) => isDangerousTerraform(args),
	tofu: (args) => isDangerousTerraform(args),
	terragrunt: (args) => isDangerousTerraform(args),
	pulumi: (args) => decidingVerb(args, PULUMI_VERBS) !== undefined,
	cdk: (args) => decidingVerb(args, CDK_VERBS) !== undefined,
	firebase: (args) => deploys(args),
	netlify: (args) => decidingVerb(args, HOSTED_VERBS) !== undefined,
	fly: (args) => decidingVerb(args, HOSTED_VERBS) !== undefined,
	flyctl: (args) => decidingVerb(args, HOSTED_VERBS) !== undefined,
	wrangler: (args) => deploys(args) && !dryRunsDeploy(args),
	serverless: (args) => decidingVerb(args, HOSTED_VERBS) !== undefined,
	sls: (args) => decidingVerb(args, HOSTED_VERBS) !== undefined,
	vercel: (args) => deploysToVercelProduction(args),
	vc: (args) => deploysToVercelProduction(args),
	kubectl: (args) => writesCluster(args) || execRemoves(args),
	oc: (args) => writesCluster(args) || execRemoves(args),
	helm: (args) => !dryRuns(args) && decidingVerb(args, HELM_VERBS) !== undefined,
	aws: (args) => decidingVerb(args, AWS_VERBS) !== undefined || args.includes("--delete"),
	gcloud: (args) => decidingVerb(args, CLOUD_VERBS) !== undefined,
	az: (args) => decidingVerb(args, CLOUD_VERBS) !== undefined,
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
	uv: (args, inContainer) => isDangerousUv(args, inContainer),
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

/**
 * Roots whose only harm is to the machine they run on: installs, permissions and services (DANGER-5). Inside a
 * container that machine is the container, so they run there. A tool that also publishes checks `inContainer` itself.
 */
export const LOCAL_MACHINE_ROOTS = new Set(
	"brew chmod chown crontab go halt pi pip pip3 pipx poweroff reboot shutdown systemctl".split(" "),
);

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
	// bash <(curl ...)
	/<\(\s*(curl|wget)\b/,
	// the same download in backticks, run: `eval`, a shell or source given it, or as the command itself
	/(^|[\s;&|(])(\S*\/)?(eval|source|(ba|z|da|k|fi)?sh)\s[^;&|\n]*`\s*(curl|wget)\b/,
	/(^|[;&|\n])\s*(\.\s+)?`\s*(curl|wget)\b/,
	// anything piped into a shell as its script (`… | bash`, `… | sh -s`)
	/\|&?\s*(\S*\/)?(ba|z|da|k|fi)?sh(\s+-[a-zA-Z]+)*\s*($|[;&|)\n])/,
	/\|&?\s*(\S*\/)?(ba|z|da|k|fi)?sh\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*s\b/,
	// shell or source reading a process substitution (`bash <(…)`, `. <(…)`)
	/(^|[\s;&|(])(\S*\/)?((ba|z|da|k|fi)?sh|source|\.)\s+(-[a-zA-Z]+\s+)*<\(/,
	// rm whose target comes from command substitution
	/\brm\b[^;&|\n]*(\$\(|`)/,
];

/** `$(curl …)`: dangerous unless the line only holds or prints what it downloads (bash/held-downloads.ts). */
export const DOWNLOAD_SUBSTITUTION = /\$\(\s*(curl|wget)\b/;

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

const POETRY_GLOBAL_VALUE_FLAGS = new Set(["-C", "--directory", "-P", "--project"]);

const TWINE_GLOBAL_VALUE_FLAGS = new Set(["--config-file"]);

/** gh options that take a value; `-R` is accepted before the group and between group and action. */
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "-H", "--hostname"]);

const NO_VALUE_FLAGS = new Set<string>();

const GO_GLOBAL_VALUE_FLAGS = new Set(["-C"]);

const UV_GLOBAL_VALUE_FLAGS = new Set(["--directory", "--project", "--cache-dir", "--config-file", "--python", "-p", "--color"]);

const COMPOSE_VALUE_FLAGS = new Set([
	"-f",
	"--file",
	"-p",
	"--project-name",
	"--profile",
	"--env-file",
	"--project-directory",
	"--ansi",
	"--parallel",
	"--progress",
]);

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

/** The non-option words, without the values of `valueFlags`: a group and its action can have options between them. */
function fromSubcommandWords(args: string[], valueFlags: Set<string>): string[] {
	const words: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (!args[i].startsWith("-")) words.push(args[i]);
		else if (valueFlags.has(args[i])) i++;
	}
	return words;
}

/** A tool's verbs: `write` ones are dangerous, `read` ones are not, and either kind ends the search. */
interface Verbs {
	write: Pick<Set<string>, "has">;
	read: Pick<Set<string>, "has">;
	/** Options that take a separate value, which is skipped. */
	valueFlags: Set<string>;
	/** Common options that take none, so the word after one is not its value. */
	switches?: Set<string>;
}

function verbs(write: string, read: string, valueFlags = "", switches = ""): Verbs {
	return { write: wordSet(write), read: wordSet(read), valueFlags: wordSet(valueFlags), switches: wordSet(switches) };
}

function wordSet(words: string): Set<string> {
	return new Set(words.split(" ").filter(Boolean));
}

/**
 * The first word that is one of the tool's verbs, when it is a write; a resource or file named like a verb comes
 * later and decides nothing. After an option that is not listed, a read verb may be its value, so the search goes on.
 */
function decidingVerb(args: string[], { write, read, valueFlags, switches }: Verbs): { verb: string; rest: string[] } | undefined {
	for (let i = 0; i < args.length; i++) {
		const a = args[i] as string;
		if (a.startsWith("-")) {
			if (valueFlags.has(a)) i++;
			continue;
		}
		if (write.has(a)) return { verb: a, rest: args.slice(i + 1) };
		const before = args[i - 1] ?? "";
		const mayBeValue = before.startsWith("-") && !before.includes("=") && !switches?.has(before);
		if (read.has(a) && !mayBeValue) return undefined;
	}
	return undefined;
}

const KUBE_VERBS = verbs(
	"apply create delete replace patch edit scale autoscale set expose drain cordon uncordon rollout taint new-app tag certificate secrets secret adm policy",
	// `label` to `import-image` are exempt by name (DANGER-4)
	"get describe logs top explain version api-resources api-versions cluster-info auth config diff wait events port-forward proxy attach exec completion options kustomize help whoami project projects status login logout new-project rsync extract process observe label annotate run cp start-build import-image",
	"-n --namespace --context --cluster --user --kubeconfig -s --server --as --as-group --token --request-timeout --cache-dir --certificate-authority --client-certificate --client-key --tls-server-name --username --password -v --v --loglevel",
	"-A --all-namespaces --insecure-skip-tls-verify --match-server-version --warnings-as-errors --disable-compression",
);

/** A kubectl or oc command that changes the cluster. */
function writesCluster(args: string[]): boolean {
	if (dryRuns(args)) return false;
	const found = decidingVerb(args, KUBE_VERBS);
	if (found === undefined) return false;
	const [next, after] = fromSubcommandWords(found.rest, KUBE_VERBS.valueFlags);
	switch (found.verb) {
		case "set":
			// `--list` prints, `--local` edits the file it was given
			return !hasAny(beforePaths(args), ["--list", "--list=true", "--local", "--local=true"]);
		case "rollout":
			return !READ_ONLY_KUBECTL_PAIRS.has(`rollout ${next ?? ""}`);
		case "certificate":
			return next === "approve" || next === "deny";
		case "secrets":
		case "secret":
			return next === "link";
		case "policy":
			return /^(add|remove)-/.test(next ?? "");
		case "new-app":
			return !hasAny(found.rest, ["--search", "-S", "--list", "-L"]);
		case "adm":
			if (next === "certificate") return after === "approve" || after === "deny";
			if (next === "policy") return !/^(who-can|scc-review|scc-subject-review)?$/.test(after ?? "");
			// prune only previews without --confirm
			if (next === "prune") return hasAny(beforePaths(args), ["--confirm", "--confirm=true"]);
			return ["drain", "cordon", "uncordon", "taint"].includes(next ?? "");
		default:
			return true;
	}
}

/** `--dry-run`, client or server, before any `--`; the last one counts. */
function dryRuns(args: string[]): boolean {
	const own = beforePaths(args);
	const at = own.reduce((last, a, k) => (a === "--dry-run" || a.startsWith("--dry-run=") ? k : last), -1);
	if (at === -1) return false;
	const value = own[at] === "--dry-run" ? own[at + 1] : own[at]?.slice("--dry-run=".length);
	return own[at] === "--dry-run" ? value !== "none" && value !== "false" : /^(client|server|true)$/.test(value ?? "");
}

// `plugin` is left out so that `helm plugin install` still asks: it downloads and runs code
const HELM_VERBS = verbs(
	"install upgrade uninstall delete del un rollback push",
	"get list ls status history show inspect search repo template lint pull package dependency env version verify create completion diff help registry test",
	"-n --namespace --kube-context --kubeconfig --kube-apiserver --kube-token --kube-as-user --kube-ca-file --registry-config --repository-config --repository-cache",
	"--debug --kube-insecure-skip-tls-verify -A --all-namespaces",
);

const TERRAFORM_VERBS = verbs(
	"apply destroy run-all",
	"plan init validate fmt output show state workspace providers graph console test get refresh import login logout version modules metadata",
	"",
	"-no-color -json",
);

function isDangerousTerraform(args: string[]): boolean {
	return decidingVerb(args, TERRAFORM_VERBS) !== undefined;
}

const PULUMI_VERBS = verbs(
	"up destroy",
	"preview stack config logs about whoami version login logout new plugin policy state",
	"-s --stack",
	"-y --yes --non-interactive --json",
);

const CDK_VERBS = verbs(
	"deploy destroy",
	"synth synthesize diff ls list bootstrap doctor init context metadata docs import",
	"",
	"-v --verbose --debug --no-color --json",
);

const HOSTED_VERBS = verbs(
	"deploy",
	"logs log tail status list ls dev build package serve init login logout open help emulators:start config info",
	"-a --app -c --config -P --project -e --env -s --stage --site --token --cwd",
	"--debug --json --verbose -y --yes",
);

function deploys(args: string[]): boolean {
	return decidingVerb(args, HOSTED_VERBS) !== undefined;
}

/** `wrangler deploy` has `--dry-run`; `wrangler pages deploy` has none. */
function dryRunsDeploy(args: string[]): boolean {
	return dryRuns(args) && fromSubcommandWords(args, HOSTED_VERBS.valueFlags)[0] === "deploy";
}

const VERCEL_VERBS = verbs("deploy promote", "ls list logs inspect env pull build dev link whoami", "--target");

/** `vercel --prod` deploys; `vercel build --prod`, `pull` and the listings don't. */
function deploysToVercelProduction(args: string[]): boolean {
	const production =
		hasAny(args, ["--prod", "--prod=true", "--target=production"]) || args.some((a, k) => a === "--target" && args[k + 1] === "production");
	if (!production) return false;
	if (decidingVerb(args, VERCEL_VERBS) !== undefined) return true;
	return !args.some((a) => VERCEL_VERBS.read.has(a));
}

const AWS_READS = /^(ls|list|describe|get|head)(-|$)|^(cp|mv|sync|presign|mb|help|wait)$/;
const AWS_VERBS: Verbs = {
	write: matching(/^(delete|remove|terminate|destroy)|^(rm|rb)$/),
	read: matching(AWS_READS),
	valueFlags: new Set(["--profile", "--region", "--output", "--endpoint-url", "--query"]),
	switches: wordSet("--debug --no-cli-pager --no-paginate --no-verify-ssl --no-sign-request"),
};

/** gcloud and az. */
const CLOUD_VERBS: Verbs = {
	write: matching(/^(delete|remove)/),
	read: matching(/^(list|describe|show|get|read)(-|$)/),
	valueFlags: new Set([
		"--project",
		"--zone",
		"--region",
		"--account",
		"--format",
		"--filter",
		"--configuration",
		"--subscription",
		"--query",
	]),
	switches: wordSet("-q --quiet --debug --verbose --only-show-errors"),
};

/** A verb set given by a pattern, for tools whose verbs are compound names (`delete-bucket`). */
function matching(pattern: RegExp): Verbs["write"] {
	return { has: (word) => pattern.test(word) };
}

const NODE_PACKAGE_VALUE_FLAGS =
	"--registry --prefix -C --userconfig --cache --loglevel -w --workspace --filter -F --dir --cwd --otp --tag --access";
const INSTALLS = ["i", "install", "add", "uninstall", "remove", "rm", "un", "r", "unlink"];
// no `run` or `exec`: what a script or a launched command is named still counts
const NODE_PACKAGE_READS =
	"view info show v list ls outdated search test t start stop restart ci init pack audit fund explain why ping whoami doctor help cache prune dedupe link diff docs get update up";

const NODE_PACKAGE_SWITCHES =
	"-s --silent -q --quiet -d --verbose -r --recursive -g --global --json -y --yes -l --long --all -a --no-color";

/**
 * Publishing, a global install or uninstall, and writing the package manager's config (npm, pnpm, yarn). Inside a
 * container only publishing counts.
 */
function isDangerousNodePackage(tool: "npm" | "pnpm" | "yarn", args: string[], inContainer = false): boolean {
	const global =
		hasAny(args, ["-g", "--global", "--location=global"]) || args.some((a, k) => a === "--location" && args[k + 1] === "global");
	const found = decidingVerb(
		tool === "yarn" ? pastYarnWorkspace(args) : args,
		verbs(
			`publish unpublish deprecate config global ${global ? INSTALLS.join(" ") : ""}`,
			`${NODE_PACKAGE_READS} ${global ? "" : INSTALLS.join(" ")}`,
			NODE_PACKAGE_VALUE_FLAGS,
			NODE_PACKAGE_SWITCHES,
		),
	);
	if (found === undefined) return false;
	const [next] = fromSubcommandWords(found.rest, NO_VALUE_FLAGS);
	switch (found.verb) {
		case "publish":
			return !publishesNothing(tool, args);
		case "unpublish":
		case "deprecate":
			return true;
		case "config":
			return !inContainer && (next === "set" || next === "delete");
		// yarn's `global add` and `global remove`
		case "global":
			return !inContainer && (next === "add" || next === "remove");
		default:
			return !inContainer;
	}
}

/** `yarn workspace <name> …`: the name is not a verb, whatever it is called. */
function pastYarnWorkspace(args: string[]): string[] {
	const at = args.indexOf("workspace");
	return at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
}

/** A publish dry run. Not a script named publish, which runs, and not yarn classic, which has no dry run. */
function publishesNothing(tool: string, args: string[]): boolean {
	if (!dryRuns(args) || hasAny(args, ["run", "exec"])) return false;
	return tool !== "yarn" || args.includes("npm");
}

function isDangerousCargo([sub, ...rest]: string[], inContainer = false): boolean {
	if (sub === "publish") return !dryRuns(rest);
	if (sub === "yank") return true;
	if (inContainer) return false;
	// a local path install runs; `--list` only prints
	return sub === "uninstall" || (sub === "install" && !rest.some((a) => /^(--path(=|$)|--list$|--help$|-h$)/.test(a)));
}

/** `go install pkg@version` installs for the user; `go install ./...` builds the project's own commands. */
function isDangerousGo([sub, ...rest]: string[]): boolean {
	return sub === "install" && rest.some((a) => /^[^-=\s][^=\s]*@[^/\s]+$/.test(a));
}

function isDangerousUv(args: string[], inContainer = false): boolean {
	// `uv pip …`, global flags before `pip` included
	if (args.includes("pip")) return !inContainer && pipChangesMachine(args.slice(args.indexOf("pip") + 1));
	const [first, second] = fromSubcommandWords(args, UV_GLOBAL_VALUE_FLAGS);
	if (first === "publish") return !dryRuns(args);
	return !inContainer && first === "tool" && (second === "install" || second === "uninstall");
}

const MAVEN_VALUE_FLAGS = new Set(["-f", "--file", "-pl", "--projects", "-P", "-s", "--settings", "-gs", "-t", "-rf", "-T", "-l", "-D"]);

function runsMavenDeploy(args: string[]): boolean {
	return fromSubcommandWords(args, MAVEN_VALUE_FLAGS).some((a) => /^deploy(:deploy(-file)?)?$/.test(a));
}

const GRADLE_VALUE_FLAGS = new Set(["-x", "--exclude-task", "-p", "--project-dir", "--group", "--task", "--tests"]);

/** A task that publishes to a remote; `publishToMavenLocal` does not. */
function runsGradlePublish(args: string[]): boolean {
	if (hasAny(args, ["-m", "--dry-run"])) return false;
	return fromSubcommandWords(args, GRADLE_VALUE_FLAGS).some((a) =>
		/(^|:)publish(Plugins|[A-Za-z]*PublicationTo[A-Za-z]*Repository)?$/.test(a),
	);
}

/** `exec` options that take a value, long or short. */
const EXEC_VALUE_FLAGS = new Set(["--env", "--user", "--workdir", "--env-file", "--detach-keys", "--preserve-fds", "--index"]);

/** The words after `exec`'s options and its container or service: the command run inside. */
function afterExecTarget(args: string[]): string[] {
	let i = 0;
	let latest = false;
	for (; args[i]?.startsWith("-") && args[i] !== "--"; i++) {
		const a = args[i] as string;
		// podman's `--latest` names no container
		if (a === "-l" || a === "--latest") latest = true;
		// `-u root`, `-itu root`: a value letter at the end of the word takes the next one
		else if (EXEC_VALUE_FLAGS.has(a) || /^-[a-zA-Z]*[euw]$/.test(a)) i++;
	}
	const command = args.slice(latest ? i : i + 1);
	return command[0] === "--" ? command.slice(1) : command;
}

/**
 * The command `docker exec`, `compose exec` or `kubectl exec … --` runs inside a container, or undefined. It is judged
 * as a command of its own; its paths are not host paths.
 */
export function containerCommand(root: string, args: string[]): string[] | undefined {
	let words: string[];
	let compose = false;
	switch (root) {
		case "kubectl":
		case "oc": {
			const at = args.indexOf("exec");
			const end = at === -1 ? -1 : args.indexOf("--", at);
			return end === -1 ? undefined : args.slice(end + 1);
		}
		case "docker":
		case "podman":
			words = fromSubcommand(args, root === "docker" ? DOCKER_GLOBAL_VALUE_FLAGS : PODMAN_GLOBAL_VALUE_FLAGS);
			if (words[0] === "container") words = words.slice(1);
			else if (words[0] === "compose") {
				words = words.slice(1);
				compose = true;
			}
			break;
		case "docker-compose":
		case "podman-compose":
			words = args;
			compose = true;
			break;
		default:
			return undefined;
	}
	if (compose) words = fromSubcommand(words, COMPOSE_VALUE_FLAGS);
	return words[0] === "exec" ? afterExecTarget(words.slice(1)) : undefined;
}

/** `pip config set`, or an install outside the environment in use (`--user`, `--break-system-packages`, uv's `--system`). */
function pipChangesMachine(args: string[]): boolean {
	if (args[0] === "config") return args[1] === "set" || args[1] === "unset";
	if (args.includes("uninstall")) return hasAny(args, ["--break-system-packages", "--system"]);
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

const SUBTREE_VALUE_FLAGS = new Set(["-P", "--prefix", "-m", "--message", "-b", "--branch", "--annotate", "--onto"]);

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

function isDangerousGit(args: string[], inContainer = false): boolean {
	const { at, options } = gitGlobals(args);
	if (options.some(setsRunningConfigOnce)) return true;
	const sub = args[at];
	const rest = args.slice(at + 1);
	switch (sub) {
		case "push":
		case "filter-branch":
		case "filter-repo":
			return true;
		case "subtree":
			return fromSubcommandWords(rest, SUBTREE_VALUE_FLAGS)[0] === "push";
		case "lfs":
			return fromSubcommandWords(rest, NO_VALUE_FLAGS)[0] === "push";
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
			// a container's git config is its own
			if (inContainer) return false;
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
	const [group, action] = fromSubcommandWords(args, GH_VALUE_FLAGS);
	if (group === "release") return action === "create" || action === "delete" || action === "upload";
	if (group === "pr") return action === "merge" || (action === "review" && hasAny(args, ["--approve", "-a"]));
	if (group === "repo" && action === "create") return hasAny(args, ["--push", "--push=true"]);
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
