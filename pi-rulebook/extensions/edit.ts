/**
 * Changing one field of a rule file from `/rules` (docs/adr/0002-rules-and-evidence.md,
 * RB-18): the fields a user sets by choosing a value, never a regex, an example
 * or the body (those go through the model, RB-20).
 *
 * `setRuleField` is pure: it rewrites one frontmatter line and leaves every
 * other byte alone. `editRuleFile` adds the checks that make a write safe: the
 * file is the one `/rules` read, it is a regular file inside its rules folder,
 * and the result still parses to the value asked for. It reads, checks and
 * writes in one synchronous step, so a turn cannot read the file half-changed.
 *
 * Free of pi types, like rulebook.ts.
 */

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { sha256 } from "./project.ts";
import { parseRuleFile, REQUEST_MODES, RULE_TRIGGERS, type RulebookRule } from "./rulebook.ts";
import { writeFileAtomic } from "./files.ts";

/** The fields `/rules` changes, in panel order. */
export const RULE_EDIT_KEYS = ["enabled", "on", "action", "request", "judge", "refire", "description", "intent"] as const;
export type RuleEditKey = (typeof RULE_EDIT_KEYS)[number];

/** A field's value when its line is missing: no line is written to say the default. */
const DEFAULTS: Readonly<Record<RuleEditKey, string | undefined>> = {
	enabled: "true",
	on: "reply",
	action: "correct",
	request: "",
	judge: "off",
	refire: "false",
	description: undefined,
	intent: "",
};

/** A field's value as the rule has it, in the form the file takes. */
export function ruleFieldValue(rule: RulebookRule, key: RuleEditKey): string {
	if (key === "enabled") return String(rule.enabled);
	if (key === "refire") return String(rule.refire);
	if (key === "on") return rule.on.join(", ");
	if (key === "action") return rule.action;
	if (key === "request") return rule.request?.mode ?? "";
	if (key === "judge") return rule.judge;
	if (key === "description") return rule.description;
	return rule.intent ?? "";
}

/** Why a value cannot be written, or undefined. A value is one plain line that reads back as itself. */
export function valueProblem(
	rule: Pick<RulebookRule, "unlessRan" | "on" | "action" | "request">,
	key: RuleEditKey,
	value: string,
): string | undefined {
	if (/[\u0000-\u001f\u007f]/.test(value)) return "one line of plain text only";
	if (value !== value.trim()) return "no spaces at the start or end";
	if (key === "description" && value === "") return "a rule needs a description";
	if ((key === "enabled" || key === "refire") && value !== "true" && value !== "false") return `${key} is true or false`;
	const reads = value.split(", ");
	if (key === "on" && RULE_TRIGGERS.filter((one) => reads.includes(one)).join(", ") !== value)
		return "on is reply, command, or reply, command";
	if (key === "on" && rule.action === "block" && !reads.includes("command"))
		return "action: block stops a command, so the rule must read commands; set On a match to correct first";
	if (key === "action" && value !== "correct" && value !== "block") return "action is correct or block";
	if (key === "action" && value === "block" && !rule.on.includes("command"))
		return "action: block stops a command, so the rule must read commands; set Reads to commands first";
	if (key === "request" && rule.request === undefined)
		return "the rule has no regex for your request yet: use Rewrite the match… and say what you would type";
	if (key === "request" && !REQUEST_MODES.some((mode) => mode === value)) return "a request is unless-asked or when-asked";
	if (key === "judge" && value !== "off" && value !== "evidence") return "judge is off or evidence";
	if (key === "judge" && value === "evidence" && rule.unlessRan === undefined)
		return "judge: evidence needs unless-ran (the judge only checks a command that ran); add one with Rewrite the match…";
	return undefined;
}

/**
 * `text` with `key` set to `value`: the first frontmatter line with that key (in
 * any case, as the parser reads it) is replaced; a missing key gets a line before
 * the closing `---`, unless the value is the default; an empty value removes the
 * line. `request` keeps its regex and changes the key in front of it. Comments, examples, the body, the line endings and a BOM are kept.
 * `undefined` when the text has no frontmatter to change.
 */
export function setRuleField(text: string, key: RuleEditKey, value: string): string | undefined {
	const bom = text.startsWith("﻿") ? "﻿" : "";
	// each line keeps its own ending, so a file with mixed ones changes in one line only
	const lines = text.slice(bom.length).split("\n");
	const ending = (at: number): string => (lines[at]?.endsWith("\r") ? "\r" : "");
	if (lines[0]?.trimEnd() !== "---") return undefined;
	const close = lines.findIndex((line, index) => index > 0 && line.startsWith("---"));
	if (close === -1) return undefined;
	const at = lines.findIndex((line, index) => {
		if (index === 0 || index >= close || line.trimStart().startsWith("#")) return false;
		const colon = line.indexOf(":");
		if (colon < 1) return false;
		const name = line.slice(0, colon).trim().toLowerCase();
		return key === "request" ? REQUEST_MODES.some((mode) => mode === name) : name === key;
	});
	if (key === "request") {
		if (at === -1) return undefined;
		lines[at] = `${value}${lines[at].slice(lines[at].indexOf(":"))}`;
		return bom + lines.join("\n");
	}
	const remove = value === "" && key !== "description";
	const line = `${key}: ${value}`;
	if (at !== -1) {
		if (remove) lines.splice(at, 1);
		else lines[at] = line + ending(at);
	} else if (!remove && value !== DEFAULTS[key]) lines.splice(close, 0, line + ending(close - 1));
	return bom + lines.join("\n");
}

/** The folders a rule file's write goes through below its anchor (the project root or the agent folder): the rules folder's parent, then the rules folder. */
const folders = (rulesDir: string): string[] => [dirname(rulesDir), rulesDir];

export type RuleEditResult =
	| { readonly ok: true; readonly rule: RulebookRule; readonly hash: string; readonly from: string }
	| { readonly ok: false; readonly problem: string };

/**
 * Set one field of `rule`'s file. Nothing is written when the file changed since
 * `rule` was read, is not a regular file in its rules folder, or the new text does
 * not parse to `value` (RB-18). The file keeps its mode.
 */
export function editRuleFile(rule: RulebookRule, rulesDir: string, key: RuleEditKey, value: string): RuleEditResult {
	const problem = valueProblem(rule, key, value);
	if (problem !== undefined) return { ok: false, problem };
	let mode: number;
	let text: string;
	const pinned: { dir: string; dev: number; ino: number }[] = [];
	try {
		const stat = lstatSync(rule.file);
		if (!stat.isFile()) return { ok: false, problem: "the rule file is a link or not a plain file, so /rules leaves it alone" };
		// every folder between the project root (or the agent folder) and the file: `.pi` (or the package's), then the rules folder.
		// A link there would send the write outside while both real paths below still agree. Their identities are
		// pinned here and checked again right before the rename (`sameFolders`).
		for (const dir of folders(rulesDir)) {
			const folder = lstatSync(dir);
			if (!folder.isDirectory()) return { ok: false, problem: `${dir} is a link or not a folder, so /rules leaves the rules in it alone` };
			pinned.push({ dir, dev: folder.dev, ino: folder.ino });
		}
		if (realpathSync(dirname(rule.file)) !== realpathSync(rulesDir))
			return { ok: false, problem: "the rule file is not in its rules folder, so /rules leaves it alone" };
		mode = stat.mode & 0o777;
		text = readFileSync(rule.file, "utf8");
	} catch (error) {
		return { ok: false, problem: `could not read the rule file: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (sha256(text) !== rule.hash) return { ok: false, problem: "the rule file changed since /rules read it; open /rules again" };
	const next = setRuleField(text, key, value);
	if (next === undefined) return { ok: false, problem: "the rule file has no frontmatter to change" };
	const parsed = parseRuleFile(rule.file, rule.kind, next);
	if ("problem" in parsed) return { ok: false, problem: `the rule would not load: ${parsed.problem}` };
	if (ruleFieldValue(parsed, key) !== value) return { ok: false, problem: `${key} would not read back as written; edit the file by hand` };
	const from = ruleFieldValue(rule, key);
	if (next === text) return { ok: true, rule: parsed, hash: parsed.hash, from };
	try {
		writeFileAtomic(rule.file, next, mode, () => {
			// a folder swapped for a link (or another folder) since the check would put the file somewhere else
			for (const { dir, dev, ino } of pinned) {
				const now = lstatSync(dir);
				if (now.isSymbolicLink() || now.dev !== dev || now.ino !== ino) throw new Error(`${dir} changed while the rule was written`);
			}
		});
	} catch (error) {
		return { ok: false, problem: `could not write the rule file: ${error instanceof Error ? error.message : String(error)}` };
	}
	return { ok: true, rule: parsed, hash: parsed.hash, from };
}
