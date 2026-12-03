/** Blockers for rtk, gh, kubectl and container commands. */

import {
	READ_ONLY_CONTAINER_SUBCOMMANDS,
	READ_ONLY_GH_GROUPS,
	READ_ONLY_GH_SUBCOMMANDS,
	READ_ONLY_KUBECTL_PAIRS,
	READ_ONLY_KUBECTL_SUBCOMMANDS,
} from "../modes/read-only-commands.ts";
import { execBlock, plain, type Blocker } from "./git-and-flags.ts";

/** rtk subcommands that pass their args to a native command. */
export const RTK_NATIVE: Record<string, string> = { find: "find", rg: "rg", grep: "rg", tree: "tree" };

/**
 * Why a `gh` invocation isn't read-only, or undefined when it is: `gh <pr|issue|run|repo|release>
 * <view|list|diff|status|checks>` (no leading flags, no --web), or `gh api` that can only GET.
 */
export function ghBlocker(args: string[]): Blocker | undefined {
	const [group, sub] = args;
	const label = ["gh", group, sub].filter((w) => w !== undefined).join(" ");
	if (group === "api") return ghApiBlocker(args.slice(1));
	if (group === undefined || sub === undefined || !READ_ONLY_GH_GROUPS.includes(group) || !READ_ONLY_GH_SUBCOMMANDS.includes(sub)) {
		return plain(`\`${label}\` isn't a read-only gh command`);
	}
	// --web opens a browser
	if (args.slice(2).some((a) => a === "--web" || (/^-[A-Za-z]*w/.test(a) && !a.startsWith("--"))))
		return execBlock(`\`${label} --web\` opens a browser`);
	return undefined;
}

/** `gh api` is read-only when it can only send a GET: no fields, no input, no method but GET, no method-override header, not graphql. */
function ghApiBlocker(args: string[]): Blocker | undefined {
	const plainApi = plain("`gh api` can send a request that changes something (only plain GET requests are read-only)");
	let endpoint: string | undefined;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (a === "--") return plainApi;
		if (!a.startsWith("-")) {
			endpoint ??= a;
			continue;
		}
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const name = eq === -1 ? a : a.slice(0, eq);
			const value = eq === -1 ? undefined : a.slice(eq + 1);
			if (["--field", "--raw-field", "--input"].includes(name)) return plainApi;
			// another host gets the request (and the credentials for it)
			if (name === "--hostname") return plain("`gh api --hostname` sends the request to another host");
			if (name === "--method") {
				if ((value ?? args[++k])?.toUpperCase() !== "GET") return plainApi;
			} else if (name === "--header") {
				if (/override/i.test(value ?? args[++k] ?? "")) return plainApi;
			}
			continue;
		}
		// short cluster: -f/-F send fields, -X sets the method (value attached or next), -H a header
		if (/[fF]/.test(a)) return plainApi;
		const x = a.indexOf("X");
		if (x !== -1) {
			const rest = a.slice(x + 1);
			if ((rest !== "" ? rest : args[++k])?.toUpperCase() !== "GET") return plainApi;
		}
		const h = a.indexOf("H");
		if (h !== -1) {
			const rest = a.slice(h + 1);
			if (/override/i.test(rest !== "" ? rest : (args[++k] ?? ""))) return plainApi;
		}
	}
	// an absolute URL can point at any server
	if (endpoint !== undefined && /^https?:\/\//i.test(endpoint)) return plain("`gh api` with a full URL sends the request to another host");
	// graphql carries mutations in its query
	if (endpoint === undefined || /^\/?graphql/i.test(endpoint)) return plainApi;
	return undefined;
}

/** kubectl and oc options that point it at another cluster, user or kubeconfig (a kubeconfig can run a credential plugin). */
const KUBECTL_CONNECTION_FLAGS = new Set([
	"--kubeconfig",
	"--server",
	"-s",
	"--token",
	"--as",
	"--as-group",
	"--as-uid",
	"--username",
	"--password",
	"--client-certificate",
	"--client-key",
	"--certificate-authority",
	"--tls-server-name",
	"--proxy-url",
	"--cluster",
	"--user",
	"--context",
]);

/** More connection options only `oc` has. */
const OC_CONNECTION_FLAGS = new Set(["--insecure-skip-tls-verify", "--config"]);

/** kubectl options that read an arbitrary API path, write a profile file, or take a manifest (which may be a Secret). */
const KUBECTL_UNCHECKED_FLAGS = new Set(["--raw", "--profile", "--profile-output"]);

/** `oc` subcommands that only print (`project` only without a name; `whoami` only without a token flag). */
const OC_READ_ONLY_SUBCOMMANDS = ["whoami", "status", "projects", "api-versions", "project"];

/** kubectl/oc output formats that read a local template file (`-o go-template-file=path`). */
const KUBECTL_TEMPLATE_FILE_FORMATS = ["go-template-file", "jsonpath-file", "custom-columns-file"];

/** The local file an argument names through a template format (`jsonpath-file=/etc/passwd`), else the argument. */
export function templateFilePath(word: string): string {
	return /(?:^|=|-o)(?:go-template-file|jsonpath-file|custom-columns-file)=(.+)$/.exec(word)?.[1] ?? word;
}

/** An argument naming one of those formats, spaced, glued or long (`-o go-template-file=p`, `--output=go-template-file=p`, `-ogo-template-file=p`). */
function isTemplateFileArg(arg: string): boolean {
	const value = arg.replace(/^-{1,2}o(?:utput)?=?/, "");
	return KUBECTL_TEMPLATE_FILE_FORMATS.some((format) => value === format || value.startsWith(`${format}=`));
}

/**
 * `kubectl|oc get|describe|logs|top|explain|version|api-resources` on the current cluster, plus `oc whoami|status|projects|api-versions|project`
 * (a leading namespace option stays on the same cluster); Secrets and OpenShift OAuth objects still ask, and so does an output template file,
 * which reads a local path the path checks never see. `root` is the command name (`kubectl` or `oc`).
 */
export function kubectlBlocker(root: string, args: string[]): Blocker | undefined {
	const oc = root === "oc";
	// a leading namespace option (`-n ns`, `--namespace=ns`) selects a namespace on the same cluster, so it doesn't change what runs
	let at = 0;
	while (at < args.length && /^(-n|--namespace)(=|$)/.test(args[at])) at += args[at].includes("=") ? 1 : 2;
	const sub = args[at];
	// two-word subcommands that only print: `config current-context`, `rollout status`
	if (sub !== undefined && READ_ONLY_KUBECTL_PAIRS.has(`${sub} ${args[at + 1] ?? ""}`)) {
		const redirected = args
			.slice(at + 2)
			.some(
				(a) =>
					KUBECTL_CONNECTION_FLAGS.has(a.split("=")[0]) ||
					KUBECTL_UNCHECKED_FLAGS.has(a.split("=")[0]) ||
					/^-s./.test(a) ||
					isTemplateFileArg(a) ||
					/^-[fk]/.test(a) ||
					/^--(filename|kustomize)(=|$)/.test(a),
			);
		return redirected ? plain(`\`${root} ${sub} ${args[at + 1]}\` with these flags can't be checked`) : undefined;
	}
	if (sub === undefined || !(READ_ONLY_KUBECTL_SUBCOMMANDS.includes(sub) || (oc && OC_READ_ONLY_SUBCOMMANDS.includes(sub)))) {
		return plain(`\`${[root, sub].filter(Boolean).join(" ")}\` isn't a read-only ${root} command`);
	}
	const rest = args.slice(at + 1);
	if (
		rest.some((a) => KUBECTL_CONNECTION_FLAGS.has(a.split("=")[0]) || /^-s./.test(a) || (oc && OC_CONNECTION_FLAGS.has(a.split("=")[0])))
	) {
		return execBlock(`\`${root}\` pointed at another server, user or kubeconfig can't be checked`);
	}
	if (rest.some((a) => KUBECTL_UNCHECKED_FLAGS.has(a.split("=")[0]))) {
		return plain(`\`${root}\` with --raw or --profile can't be checked`);
	}
	if (oc && sub === "whoami" && rest.some((a) => a.split("=")[0] === "--show-token" || /^-[a-zA-Z]*t/.test(a))) {
		return plain("`oc whoami` with -t or --show-token prints your login token");
	}
	if (oc && sub === "project" && rest.some((a) => !a.startsWith("-"))) {
		return plain("`oc project` with a name switches the project and writes the kubeconfig");
	}
	// a manifest or kustomization can name a Secret
	if ((sub === "get" || sub === "describe") && rest.some((a) => /^-[fk]/.test(a) || /^--(filename|kustomize)(=|$)/.test(a))) {
		return plain(`\`${root} ${sub}\` from a file can't be checked (the manifest may be a Secret)`);
	}
	// `-o go-template-file=…` (likewise jsonpath/custom-columns) reads a local file the path checks never see
	if (rest.some(isTemplateFileArg)) {
		return plain(`\`${root} ${sub}\` with an output template file reads a local file that can't be checked`);
	}
	// Secret contents are credentials: reading them asks
	if (rest.some((a) => !a.startsWith("-") && /(^|[,/])secrets?(\.[a-z0-9.]+)?([,/]|$)/i.test(a))) {
		return plain(`\`${root} ${sub}\` of Secrets prints credentials`);
	}
	// OpenShift OAuth objects hold client secrets and access tokens
	if (rest.some((a) => !a.startsWith("-") && /(^|[,/])oauth(clients?|accesstokens?)(\.[a-z0-9.]+)?([,/]|$)/i.test(a))) {
		return plain(`\`${root} ${sub}\` of OAuth clients or tokens prints credentials`);
	}
	return undefined;
}

/** `docker` / `podman` ps, images, inspect, logs, version, info: the subcommand comes first, and no flag redirects the engine. */
export function containerBlocker(root: string, args: string[]): Blocker | undefined {
	const sub = args[0];
	const listing = /^(volume|network|image|container)$/.test(sub ?? "") && args[1] === "ls";
	if (sub === undefined || !(listing || READ_ONLY_CONTAINER_SUBCOMMANDS.includes(sub))) {
		return plain(`\`${[root, sub].filter(Boolean).join(" ")}\` isn't a read-only ${root} command`);
	}
	// -H / --host / --context / --config / --connection / --url point at another engine or config
	const redirect = args
		.slice(1)
		.find((a) => /^(-H|-c|--host|--context|--config|--connection|--url|--remote|--identity)(=|$)/.test(a) || /^-H./.test(a));
	if (redirect !== undefined) return execBlock(`\`${root} ${redirect.split("=")[0]}\` points ${root} at another engine`);
	return undefined;
}

export const HOSTNAME_READ_FLAGS = new Set([
	"-s",
	"-f",
	"-d",
	"-i",
	"-I",
	"-a",
	"-A",
	"--short",
	"--fqdn",
	"--long",
	"--domain",
	"--ip-address",
	"--all-ip-addresses",
	"--alias",
	"--all-fqdns",
]);

/** Variable names that usually hold credentials. */
export const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASS|CRED|AUTH/i;

/** Stricter credential names for echo/printf: whole `_`-separated parts only, so `GIT_AUTHOR_NAME`, `MONKEY` and `PASSENGER` don't match. */
export const SECRET_PRINT_NAME = /(^|_)(KEY|TOKEN|SECRET|PASS(WORD|WD)?|CRED(ENTIALS?)?|AUTH(_TOKEN)?)(_|$)|API_?KEY/i;

/** Commands whose read-only classification depends on every argument, so it can't hold behind xargs. */
export const XARGS_UNTRUSTED = new Set(["git", "rtk", "gh", "kubectl", "oc", "docker", "podman", "env", "printenv", "xxd"]);

/** Shell syntax words that start a loop, conditional or function. */
export const SHELL_SYNTAX_WORDS = new Set([
	"for",
	"while",
	"until",
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"do",
	"done",
	"case",
	"esac",
	"select",
	"function",
	"{",
	"}",
	"!",
	"[[",
]);
