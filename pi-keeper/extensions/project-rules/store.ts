import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	NAMESPACE,
	RULES_FILE,
	parseFetchHost,
	parseReadDir,
	parseRule,
	parseRules,
	parseToolRule,
	parseVerbatim,
	type ParsedRules,
	type RuleList,
} from "./parse.ts";
import { atomicWrite, findProjectRoot, rulesPath, sha256 } from "./files.ts";
import { readTrustStore, recordTrust } from "./trust.ts";

export interface LoadedRules {
	file: string;
	exists: boolean;
	/** sha256 of the content; undefined when the file is absent. */
	hash?: string;
	/** The hash is one we recorded (or there is no file). */
	trusted: boolean;
	rules: ParsedRules;
	/**
	 * Why the file exists but its rules are unknown (not valid JSON, or unreadable such as EACCES or EISDIR).
	 * While set, every shell command asks: a broken file must not silently drop the user's rules.
	 */
	broken?: string;
}

const NO_RULES: ParsedRules = {
	allow: [],
	ask: [],
	deny: [],
	readDirs: [],
	fetchHosts: [],
	allowVerbatim: [],
	allowTools: [],
	askTools: [],
	denyTools: [],
	warnings: [],
};

/** Read, parse and trust-check the project's rules file. Never throws. */
export function loadProjectRules(cwd: string, agentDir: string): LoadedRules {
	const file = rulesPath(cwd);
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file, exists: false, trusted: true, rules: NO_RULES };
		const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
		return { file, exists: true, trusted: true, rules: NO_RULES, broken: `the file cannot be read (${code})` };
	}
	const hash = sha256(text);
	const trusted = readTrustStore(agentDir)[resolve(file)] === hash;
	if (text.trim() === "") return { file, exists: true, hash, trusted, rules: NO_RULES };
	try {
		return { file, exists: true, hash, trusted, rules: parseRules(JSON.parse(text)) };
	} catch {
		return {
			file,
			exists: true,
			hash,
			trusted,
			rules: { ...NO_RULES, warnings: ["the file is not valid JSON; no rules loaded"] },
			broken: "the file is not valid JSON",
		};
	}
}

export interface SaveResult {
	file: string;
	/** Rule entries newly added (empty when all were already there). */
	added: string[];
	/** The new content was recorded as trusted (false when the file held unreviewed content). */
	trusted: boolean;
}

/** `Bash(git commit *)` for a prefix. */
export function ruleFor(prefix: readonly string[]): string {
	return `Bash(${prefix.join(" ")} *)`;
}

/** `Bash(npm test)` for an exact command. */
export function exactRuleFor(tokens: readonly string[]): string {
	return `Bash(${tokens.join(" ")})`;
}

/** The file's JSON object (`{}` when absent or empty) and whether the content it holds is trusted. Throws on a read error, invalid JSON or a non-object. */
function readRulesDoc(
	file: string,
	agentDir: string,
	approvedHash: string | undefined,
): { doc: Record<string, unknown>; existing: string | undefined; wasTrusted: boolean } {
	let existing: string | undefined;
	try {
		existing = readFileSync(file, "utf8");
	} catch (error) {
		// only a missing file is empty: writing over one we could not read would drop the user's rules
		const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
		if (code !== "ENOENT") throw new Error(`${file} cannot be read (${code}); not overwriting it`);
		existing = undefined;
	}
	let doc: Record<string, unknown> = {};
	if (existing !== undefined && existing.trim() !== "") {
		let parsed: unknown;
		try {
			parsed = JSON.parse(existing);
		} catch {
			throw new Error(`${file} is not valid JSON; not overwriting it`);
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
			throw new Error(`${file} is not a JSON object; not overwriting it`);
		doc = parsed as Record<string, unknown>;
	}
	const wasTrusted =
		existing === undefined ||
		existing.trim() === "" ||
		readTrustStore(agentDir)[resolve(file)] === sha256(existing) ||
		approvedHash === sha256(existing);
	return { doc, existing, wasTrusted };
}

const asObject = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Add rule entries (`Bash(...)` text) to one list of the project's file,
 * keeping every other key, deduping, with stable 2-space formatting. Each
 * entry must pass parseRule for that list (allow: rememberable only). The
 * new content is recorded as trusted only when the content it replaces was:
 * the file is absent, its hash is recorded, or it equals `approvedHash` (the
 * user reviewed it this session). Otherwise unreviewed rules would be
 * blessed by our write. Throws on I/O errors, an invalid entry, or a file
 * that cannot be read or isn't a JSON object (it is never overwritten).
 */
export function saveRules(cwd: string, agentDir: string, list: RuleList, entries: readonly string[], approvedHash?: string): SaveResult {
	const root = findProjectRoot(cwd);
	const file = join(root, RULES_FILE);
	for (const entry of entries) {
		const special = list === "allow" ? (parseReadDir(entry) ?? parseFetchHost(entry) ?? parseVerbatim(entry)) : undefined;
		const parsed = special ?? parseToolRule(entry) ?? parseRule(entry, list);
		if ("error" in parsed) throw new Error(`${entry}: ${parsed.error}`);
	}
	const { doc, wasTrusted } = readRulesDoc(file, agentDir, approvedHash);
	const ns = asObject(doc[NAMESPACE]);
	const permissions = asObject(ns.permissions);
	const current: unknown[] = Array.isArray(permissions[list]) ? (permissions[list] as unknown[]) : [];
	const added: string[] = [];
	for (const entry of entries) {
		if (!current.includes(entry) && !added.includes(entry)) added.push(entry);
	}
	if (added.length > 0) {
		doc[NAMESPACE] = { ...ns, permissions: { ...permissions, [list]: [...current, ...added] } };
		const content = `${JSON.stringify(doc, null, 2)}\n`;
		atomicWrite(file, content);
		ensureGitExclude(root);
		if (wasTrusted) recordTrust(agentDir, file, sha256(content));
	}
	return { file, added, trusted: wasTrusted };
}
export function saveAllowRules(cwd: string, agentDir: string, prefixes: readonly (readonly string[])[], approvedHash?: string): SaveResult {
	return saveRules(cwd, agentDir, "allow", prefixes.map(ruleFor), approvedHash);
}

export interface RemoveResult {
	file: string;
	/** The entry was in the list and is gone. */
	removed: boolean;
	/** The new content was recorded as trusted (same rule as saveRules). */
	trusted: boolean;
}

/**
 * Remove the entry `ruleText` (as written, trimmed) from one list of the
 * project's file. Other keys and entries are kept; an emptied list is
 * dropped. Trust works as in saveRules: the new hash is recorded only if the
 * replaced content was trusted or equals `approvedHash`. Nothing is written
 * when the entry isn't there. Throws on I/O errors or a file that cannot be
 * read or isn't a JSON object.
 */
export function removeRule(cwd: string, agentDir: string, list: RuleList, ruleText: string, approvedHash?: string): RemoveResult {
	const root = findProjectRoot(cwd);
	const file = join(root, RULES_FILE);
	const { doc, existing, wasTrusted } = readRulesDoc(file, agentDir, approvedHash);
	if (existing === undefined) return { file, removed: false, trusted: wasTrusted };
	const ns = asObject(doc[NAMESPACE]);
	const permissions = asObject(ns.permissions);
	const current: unknown[] = Array.isArray(permissions[list]) ? (permissions[list] as unknown[]) : [];
	const wanted = ruleText.trim();
	const kept = current.filter((e) => !(typeof e === "string" && e.trim() === wanted));
	if (kept.length === current.length) return { file, removed: false, trusted: wasTrusted };
	const { [list]: _dropped, ...rest } = permissions;
	doc[NAMESPACE] = { ...ns, permissions: kept.length > 0 ? { ...rest, [list]: kept } : rest };
	const content = `${JSON.stringify(doc, null, 2)}\n`;
	atomicWrite(file, content);
	if (wasTrusted) recordTrust(agentDir, file, sha256(content));
	return { file, removed: true, trusted: wasTrusted };
}

/** The `info/exclude` file for the repo at `root`, when simple to find. */
function gitExcludePath(root: string): string | undefined {
	const dotGit = join(root, ".git");
	try {
		if (statSync(dotGit).isDirectory()) return join(dotGit, "info", "exclude");
		// worktree/submodule: `.git` is a file `gitdir: <path>`; excludes live in the common dir
		const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
		if (m === null) return undefined;
		const gitdir = resolve(root, m[1].trim());
		let common = gitdir;
		try {
			common = resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim());
		} catch {
			// no commondir: a plain gitdir (submodule)
		}
		return join(common, "info", "exclude");
	} catch {
		return undefined;
	}
}

/** Best effort: list the rules file in `.git/info/exclude` (never `.gitignore`). */
export function ensureGitExclude(root: string): void {
	const exclude = gitExcludePath(root);
	if (exclude === undefined) return;
	try {
		let current = "";
		try {
			current = readFileSync(exclude, "utf8");
		} catch {
			// created below
		}
		const entry = ".pi/settings.local.json";
		if (current.split("\n").some((line) => [entry, `/${entry}`].includes(line.trim()))) return;
		mkdirSync(dirname(exclude), { recursive: true });
		appendFileSync(exclude, `${current === "" || current.endsWith("\n") ? "" : "\n"}${entry}\n`);
	} catch {
		// read-only repo or unusual layout: skip quietly
	}
}
