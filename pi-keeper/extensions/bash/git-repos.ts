import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { RTK_DISPLAY_FLAGS } from "../modes/command-names.ts";
import { READ_ONLY_GIT_SUBCOMMANDS, READ_ONLY_RTK_SUBCOMMANDS } from "../modes/read-only-commands.ts";
import { gitRepoRootOf, isInside, realpathLoose, resolvePath } from "./paths.ts";
import {
	GIT_REPO_FLAGS,
	checkGitBranchArgs,
	execBlock,
	gitProgramForm,
	globMayBecomeFlag,
	globReason,
	listTargets,
	optionValues,
	plain,
	writeBlock,
	type Blocker,
} from "./git-and-flags.ts";
import { RTK_NATIVE } from "./tool-blockers.ts";
import { flagBlocker } from "./write-targets.ts";

/**
 * Why a git invocation isn't read-only, or undefined when it is (also used
 * for `rtk git ...`; `label` names the command in the reason).
 */
export function gitBlocker(args: string[], cwd: string | undefined, label = "git", gitRepos?: readonly string[]): Blocker | undefined {
	const outputs = optionValues(args, "", ["--output"], "", false, 4);
	if (outputs === null || outputs.length > 0) {
		const words = outputs ?? [];
		return writeBlock(
			words.length === 0 ? `\`${label} --output\` writes a file` : `\`${label} --output\` writes ${listTargets(words)}`,
			`${label} --output`,
			outputs === null ? null : words.map((word) => ({ word, glob: false })),
		);
	}
	let i = 0;
	while (i < args.length && args[i].startsWith("-")) {
		const a = args[i];
		// -c / --config-env / --exec-path can make git run arbitrary programs
		if (a === "-c" || a.startsWith("--config-env") || a.startsWith("--exec-path")) {
			return execBlock(`\`${label} ${a.split("=")[0]}\` can make git run programs`);
		}
		// another repo's config can run programs (core.fsmonitor): cwd only
		const eq = a.startsWith("--") ? a.indexOf("=") : -1;
		const flag = eq === -1 ? a : a.slice(0, eq);
		const inline = eq === -1 ? undefined : a.slice(eq + 1);
		if (GIT_REPO_FLAGS.has(flag)) {
			const dir = inline ?? args[i + 1];
			// the target must be inside the cwd and in the cwd's own repo (a nested repo's hooks and fsmonitor would run)
			if (cwd === undefined || dir === undefined || foreignGitDir(resolvePath(dir, cwd), cwd, gitRepos)) {
				return execBlock(`\`${label} ${flag}\` points git outside the working directory (that repo's config and hooks would run)`);
			}
			if (inline === undefined) i++;
		} else if (a === "--namespace") {
			i++;
		}
		i++;
	}
	const sub = args[i];
	const rest = args.slice(i + 1);
	if (sub === undefined) return plain(`\`${label}\` without a subcommand`);
	if (READ_ONLY_GIT_SUBCOMMANDS.includes(sub)) {
		// git grep -O opens matches in a pager/editor command
		const opensPager = sub === "grep" && rest.some((a) => /^-O/.test(a) || a.startsWith("--open-files-in-pager"));
		return opensPager ? execBlock(`\`${label} grep -O\` opens matches in another program`) : undefined;
	}
	const program = gitProgramForm(sub, rest);
	if (program !== undefined) return execBlock(program);
	const withArgs = plain(`\`${[label, sub, rest[0]].filter((w) => w !== undefined).join(" ")}\` can change the repository`);
	switch (sub) {
		case "branch":
			return checkGitBranchArgs(rest) ? undefined : withArgs;
		case "tag": {
			if (rest.length === 0) return undefined;
			const listing = rest.includes("-l") || rest.includes("--list");
			const writing = rest.some((a) =>
				["-d", "--delete", "-a", "--annotate", "-s", "--sign", "-f", "--force", "-m", "-F", "-u", "--message", "--file"].some(
					(f) => a === f || a.startsWith(`${f}=`),
				),
			);
			return listing && !writing ? undefined : withArgs;
		}
		case "remote":
			return rest.every((a) => a === "-v" || a === "--verbose") || rest[0] === "show" || rest[0] === "get-url" ? undefined : withArgs;
		case "stash":
			return rest[0] === "list" || rest[0] === "show" ? undefined : withArgs;
		case "reflog":
			return rest[0] === undefined || rest[0] === "show" || rest[0].startsWith("-") ? undefined : withArgs;
		case "worktree":
			return rest[0] === "list" ? undefined : withArgs;
		case "config": {
			if (rest[0] === "get" || rest[0] === "list") return undefined;
			const reading = rest.some((a) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(a));
			const writing = rest.some((a) =>
				["--unset", "--unset-all", "--add", "--replace-all", "--edit", "-e", "--rename-section", "--remove-section"].includes(a),
			);
			return reading && !writing ? undefined : withArgs;
		}
		default:
			return plain(`\`${label} ${sub}\` isn't a read-only git command`);
	}
}

export function rtkBlocker(args: string[], globs: boolean[], cwd: string | undefined, gitRepos?: readonly string[]): Blocker | undefined {
	let i = 0;
	// only display-only global flags are known; any other changes what rtk does
	while (i < args.length && args[i].startsWith("-")) {
		if (!RTK_DISPLAY_FLAGS.test(args[i])) return plain(`\`rtk ${args[i]}\` is an rtk option that can't be checked`);
		i++;
	}
	const sub = args[i];
	if (sub === undefined) return plain("`rtk` without a subcommand");
	const rest = args.slice(i + 1);
	const restGlobs = globs.slice(i + 1);
	if (sub === "git") return gitBlocker(rest, cwd, "rtk git", gitRepos);
	const native = RTK_NATIVE[sub];
	if (native !== undefined) {
		const glob = rest.find((word, k) => restGlobs[k] && globMayBecomeFlag(word));
		if (glob !== undefined) return execBlock(globReason(`rtk ${sub}`, glob));
		return flagBlocker(native, rest, `rtk ${sub}`);
	}
	return READ_ONLY_RTK_SUBCOMMANDS.includes(sub) ? undefined : plain(`\`rtk ${sub}\` isn't on the read-only rtk list`);
}

/**
 * True when git run in `dir` would use another repository than the one at
 * `cwd` (crossesRepoBoundary) and that repository is not granted for the
 * session (gitRepos, realpaths of repo roots from gitRepoRootOf).
 */
export function foreignGitDir(dir: string, cwd: string, gitRepos?: readonly string[]): boolean {
	return crossesRepoBoundary(dir, cwd) && !inGrantedRepo(dir, gitRepos);
}

/** True when `dir` belongs to a git repo the user granted for the session (its repo root is in gitRepos). */
export function inGrantedRepo(dir: string, gitRepos?: readonly string[]): boolean {
	if (gitRepos === undefined || gitRepos.length === 0) return false;
	const root = gitRepoRootOf(dir);
	return root !== undefined && gitRepos.includes(root);
}

/**
 * True when running git in `dir` would use a different repo than the one at
 * `cwd`: `dir` is outside `cwd`, or it or an ancestor strictly below `cwd`
 * has a `.git` entry (directory, or file for worktrees/submodules). Symlinks
 * are resolved. Reusable for `git -C <dir>`.
 */
export function crossesRepoBoundary(dir: string, cwd: string): boolean {
	const root = realpathLoose(resolve(cwd));
	let current = realpathLoose(resolve(cwd, dir));
	if (!isInside(current, root)) return true;
	while (current !== root) {
		if (existsSync(join(current, ".git"))) return true;
		const parent = dirname(current);
		if (parent === current) return true; // defensive: never reached the root
		current = parent;
	}
	return false;
}

/** Git globals that only change display or locking; the rest of the list is deliberately tiny. */
const GIT_HARMLESS_FLAGS = new Set(["--no-pager", "--no-optional-locks"]);

/**
 * Index where the subcommand starts when `git [-C <dir>]… [harmless flags]
 * <sub> …` can be treated as `git <sub> …`: the only globals are `-C <dir>`
 * (repeatable, relative to `dir`) and GIT_HARMLESS_FLAGS, and the final
 * directory is inside the cwd and not in a nested repo. Never for `-c`,
 * `--git-dir`, `--work-tree`, `--exec-path`, `--namespace`, `--config-env`.
 */
export function gitSubcommandStart(
	argv: readonly string[],
	globs: readonly boolean[],
	dir: string | undefined,
	cwd: string | undefined,
	gitRepos?: readonly string[],
): number | undefined {
	if (basename(argv[0] ?? "") !== "git") return undefined;
	let i = 1;
	let target = dir;
	while (i < argv.length && argv[i].startsWith("-")) {
		if (GIT_HARMLESS_FLAGS.has(argv[i])) {
			i++;
		} else if (argv[i] === "-C") {
			const value = argv[i + 1];
			if (value === undefined || globs[i + 1] === true || value.includes("$") || target === undefined) return undefined; // quoted "$D" still expands
			target = resolvePath(value, target);
			i += 2;
		} else return undefined;
	}
	if (i === 1 || i >= argv.length) return undefined; // nothing to normalize, or no subcommand left
	if (target !== dir && (cwd === undefined || foreignGitDir(target ?? "", cwd, gitRepos))) return undefined;
	return i;
}

/** Flags that name the file a command takes its instructions from. */
const PROJECT_FILE_FLAGS: Record<string, readonly string[]> = {
	make: ["-f", "--file", "--makefile"],
	gmake: ["-f", "--file", "--makefile"],
	cargo: ["--manifest-path"],
};

export function projectFiles(name: string, args: readonly string[]): string[] {
	const flags = Object.hasOwn(PROJECT_FILE_FLAGS, name) ? PROJECT_FILE_FLAGS[name] : [];
	return args.flatMap((word, i) => {
		const flag = flags.find((f) => word === f || (f.startsWith("--") ? word.startsWith(`${f}=`) : word.startsWith(f)));
		if (flag === undefined) return [];
		const value = word === flag ? args[i + 1] : word.slice(flag.length + (flag.startsWith("--") ? 1 : 0));
		return value === undefined ? [] : [value];
	});
}
