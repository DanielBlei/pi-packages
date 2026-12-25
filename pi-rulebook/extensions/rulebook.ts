/**
 * The rulebook (docs/adr/0002-rules-and-evidence.md): behaviour rules that fire only when the model goes off-script.
 *
 * A rule is one Markdown file: a frontmatter block with a `description` and a regex `condition`, and a body that is
 * the correction. The body is not in the prompt, so a rule costs no context until it matches what the model says or
 * runs. This module parses and loads rule files, matches them, renders the correction or the reason of a block, and
 * reads fire records back from the branch; engine.ts decides when.
 *
 * The rule file shape (description + condition + body), once-per-session by rule name, and skipping an uncompilable
 * pattern with a warning are ideas from oh-my-pi's rulebook (https://github.com/can1357/oh-my-pi, MIT); no code was
 * taken.
 *
 * Free of pi types and pi imports, so every rule is unit-tested with plain strings and temp dirs. That is also why
 * the frontmatter is split by hand: one flat `key: value` per line and one condition per rule.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { mentionIn } from "./asked.ts";
import { atStart, type Command, commandsIn } from "./commands.ts";
import { provesClaim } from "./evidence.ts";
import { disowned } from "./take-back.ts";
import { TOO_SLOW, withDeadline } from "./deadline.ts";
import { oldUserRuleDir, ruleFolders, userRuleDir } from "./paths.ts";
import { RULE_BLOCK, RULE_WARNING, RULE_WARNING_COMMAND } from "./prompts.ts";
import { sha256 } from "./project.ts";

/** `customType` of the hidden correction. Never shown in the transcript. */
export const RULE_MESSAGE = "pi-rulebook-correction";

/**
 * `customType` of a fired rule: one `custom` entry per rule per session. It is
 * the session record (read back from the branch) and the card (cards.ts renders
 * it). Custom entries never reach the model.
 */
export const RULE_FIRED_ENTRY = "pi-rulebook-fired";

/** The names pi-keeper used: still read, never written, so a resumed session does not repeat a correction (FILE-6). */
const CORRECTION_TYPES = new Set([RULE_MESSAGE, "pi-keeper-rule"]);
export const FIRED_TYPES = new Set([RULE_FIRED_ENTRY, "pi-keeper-rule-fired"]);

/** `customType` of a fire's outcome, appended when the run settles (docs/adr/0002, RB-6). */
export const RULE_OUTCOME_ENTRY = "pi-rulebook-outcome";

/** `customType` of one judge call (RB-14): `{ rule, model, answer, ms, proofs }`, whatever the answer. */
export const RULE_JUDGED_ENTRY = "pi-rulebook-judged";
export const OUTCOME_TYPES = new Set([RULE_OUTCOME_ENTRY, "pi-keeper-rule-outcome"]);
export const JUDGED_TYPES = new Set([RULE_JUDGED_ENTRY, "pi-keeper-rule-judged"]);

/** `customType` of the entry each `/rules` change leaves: rule, file, key, old and new value (RB-18). */
export const RULE_EDITED_ENTRY = "pi-rulebook-edited";

export type RuleOutcome = "acted" | "taken back" | "no action" | "replied" | "no chance" | "aborted";

/**
 * How much of the finished answer a condition is matched against: the tail, in
 * characters. A regex is user data and runs inside an awaited turn boundary, so
 * a catastrophic pattern must not be handed a megabyte of text; violations sit
 * at the end of an answer in practice (a claim about the work just done).
 */
export const RULE_SCAN_CAP = 20_000;

/**
 * Longest rule BODY carried in one correction, in characters. Capped per rule, not
 * for the batch, so one long rule cannot crowd out a second rule that fired with
 * it. A rule is a sentence or two, not a document.
 */
export const RULE_BODY_CAP = 1_200;

/**
 * Hard ceiling for the rendered correction, in characters. Reached only by many
 * rules firing in one turn (per-body caps make a one-rule message far smaller).
 */
export const RULE_TEXT_CAP = 4_000;

/** How many fires in one run may ask for a continuation (see engine.ts, turn_end). */
export const RULES_PER_RUN_CAP = 2;

/** What a rule reads (RB-28): the finished reply, or the shell commands the model runs. */
export const RULE_TRIGGERS = ["reply", "command"] as const;
export type RuleTrigger = (typeof RULE_TRIGGERS)[number];

/** `unless-asked`: no fire while the request stands. `when-asked`: a fire only for the message that asks. */
export const REQUEST_MODES = ["unless-asked", "when-asked"] as const;
export interface RuleRequest {
	readonly mode: (typeof REQUEST_MODES)[number];
	readonly pattern: RegExp;
}

export interface RulebookRule {
	/** The file name without `.md`; the identity for once-per-session and for `/rules`. */
	readonly name: string;
	/** Where it came from: the user's own directory, or the project's (reviewed once). */
	readonly kind: "user" | "project";
	readonly file: string;
	readonly description: string;
	readonly on: readonly RuleTrigger[];
	/** `block` stops a command that matches; `correct` corrects after it ran (RB-37, RB-38). */
	readonly action: "correct" | "block";
	/** The condition as written, for `/rules`; the compiled form is `pattern`. */
	readonly condition: string;
	readonly pattern: RegExp;
	/** The correction text: what the model is told when the rule fires. */
	readonly body: string;
	readonly hash: string;
	/** The rule's purpose in plain English (RB-7); the judge reads it with the description. */
	readonly intent?: string;
	/** Tested on the matched sentence only: a match there means no fire (RB-1). */
	readonly except?: RegExp;
	/** A command that proves the claim: evidence after the last edit means no fire (RB-3, RB-4). */
	readonly unlessRan?: RegExp;
	/** What the user asked for decides whether the rule applies (RB-33, RB-41). */
	readonly request?: RuleRequest;
	readonly judge: RuleJudge;
	/** Fire on every matching answer, with no once-per-session or once-per-run state (RB-13). */
	readonly refire: boolean;
	/** `enabled: false` turns the rule off; it is listed by `/rules` and never fires (RB-16). */
	readonly enabled: boolean;
	/** Example sentences, checked when the file is parsed (RB-10). */
	readonly examples: {
		readonly fires: readonly string[];
		readonly quiet: readonly string[];
		/** Messages that ask, and messages that do not (RB-35). */
		readonly asked: readonly string[];
		readonly notAsked: readonly string[];
	};
}

export type RuleJudge = "off" | "evidence";
/** RB-8a: values from early versions still load; `fire` (a judge on every fire) is gone. */
const JUDGE_VALUES: Readonly<Record<string, RuleJudge>> = {
	off: "off",
	evidence: "evidence",
	act: "evidence",
	both: "evidence",
	fire: "off",
};

/** What decided a fire (RB-8): the regex and evidence alone, the judge's "no", or a judge that gave no verdict. */
export type FireCause = "regex" | "judge" | "no verdict";

/** A rule that matched, with the sentence or the command that matched it (RB-1, RB-11, RB-36). */
export interface RuleMatch {
	readonly rule: RulebookRule;
	readonly sentence: string;
	/** Absent for a reply, as in every record of 0.1.0. */
	readonly on?: "command";
}

/** A file that could not become a rule, and why (reported once, then skipped). */
export interface RulebookProblem {
	readonly file: string;
	readonly problem: string;
}

export interface LoadedRulebook {
	/** Usable rules, user files first (a user rule shadows a project rule of the same name). */
	readonly rules: readonly RulebookRule[];
	/** One line per skipped file. */
	readonly problems: readonly RulebookProblem[];
	/** Project files whose content the user has not reviewed yet (trust gate). */
	readonly untrusted: readonly { readonly file: string; readonly hash: string; readonly text: string }[];
	/** Rules turned off with `enabled: false`: listed by `/rules`, never matched (RB-16). */
	readonly disabled: readonly RulebookRule[];
}

/** Rule files are Markdown; a directory holds nothing else we read. */
export const RULE_FILE = /\.md$/i;

/** Frontmatter keys that may repeat; each repeat adds one value to `lists`. */
const LIST_KEYS = new Set(["fires", "quiet", "asked", "not-asked"]);

/**
 * Split `---` frontmatter from the body. Flat `key: value` lines only, with
 * surrounding single or double quotes stripped; a repeat of a key keeps the
 * first, except the example keys (`LIST_KEYS`), which collect into `lists`.
 * Everything after the closing `---` is the body (trimmed).
 *
 * Hand-written so this module needs no YAML and no pi import. A value may
 * contain `:` (a regex often does): the split is at the first one.
 */
export function splitFrontmatter(text: string): {
	readonly fields: Record<string, string>;
	readonly lists: Record<string, string[]>;
	readonly body: string;
} {
	const normalized = text.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
	if (!normalized.startsWith("---\n")) return { fields: {}, lists: {}, body: normalized.trim() };
	const end = normalized.indexOf("\n---", 3);
	if (end === -1) return { fields: {}, lists: {}, body: normalized.trim() };
	const fields: Record<string, string> = {};
	const lists: Record<string, string[]> = {};
	for (const line of normalized.slice(4, end).split("\n")) {
		if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
		const at = line.indexOf(":");
		if (at <= 0) continue;
		const key = line.slice(0, at).trim().toLowerCase();
		if (LIST_KEYS.has(key)) {
			const value = unquote(line.slice(at + 1).trim());
			if (value !== "") (lists[key] ??= []).push(value);
			continue;
		}
		if (key === "" || key in fields) continue;
		fields[key] = unquote(line.slice(at + 1).trim());
	}
	return { fields, lists, body: normalized.slice(end + 4).trim() };
}

function unquote(value: string): string {
	if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))))
		return value.slice(1, -1);
	return value;
}

/**
 * Compile one condition. A leading inline flag group (`(?i)`, `(?m)`, `(?s)`,
 * or a combination) becomes the RegExp flags, as in the reference
 * implementation; `g` is never set, because `test()` with `g` carries state from
 * one call to the next. `undefined` means the pattern does not compile.
 */
export function compileCondition(source: string): RegExp | undefined {
	let flags = "";
	let rest = source;
	for (;;) {
		const inline = /^\(\?([ims]+)\)/.exec(rest);
		if (inline === null) break;
		flags = [...new Set(flags + inline[1])].join("");
		rest = rest.slice(inline[0].length);
	}
	try {
		return new RegExp(rest, flags);
	} catch {
		return undefined;
	}
}

/** Text no rule should match; a condition that does fires on every answer. */
const NEUTRAL_TEXTS = ["", " ", "qqq vvv."];

/**
 * One rule file to a rule, or the reason it cannot be one. Pure: the caller
 * decides what to do with `{ problem }` (review.ts reports it once and skips).
 */
export function parseRuleFile(file: string, kind: "user" | "project", text: string): RulebookRule | RulebookProblem {
	const name = basename(file).replace(RULE_FILE, "");
	const { fields, lists, body } = splitFrontmatter(text);
	if (!text.replace(/^\uFEFF/, "").startsWith("---")) {
		const literal = text.includes("\\n") && !text.includes("\n---");
		return {
			file,
			problem: `no frontmatter: the file must start with a --- line, then description: and condition: lines, then ---${literal ? " (the file contains a literal \\n, not line breaks)" : ""}`,
		};
	}
	const description = fields.description ?? "";
	const condition = fields.condition ?? "";
	if (description === "") return { file, problem: "no `description:` in the frontmatter" };
	if (condition === "") return { file, problem: "no `condition:` in the frontmatter (the regex that makes it fire)" };
	const pattern = compileCondition(condition);
	if (pattern === undefined) return { file, problem: `the condition does not compile as a regex: ${condition}` };
	// a pattern that matches text no rule is about (`(a|b)*` is optional, so it matches everywhere) would fire on every answer
	const neutral = withDeadline(() => NEUTRAL_TEXTS.some((sample) => pattern.test(sample)));
	if ("late" in neutral) return { file, problem: TOO_SLOW };
	if (neutral.value) return { file, problem: `the condition matches ordinary text, so it would fire on every answer: ${condition}` };
	if (body === "") return { file, problem: "the body is empty, so there is no correction to send" };

	const optionalPattern = (key: string): RegExp | string | undefined => {
		const source = fields[key] ?? "";
		if (source === "") return undefined;
		return compileCondition(source) ?? `\`${key}:\` does not compile as a regex: ${source}`;
	};
	const except = optionalPattern("except");
	if (typeof except === "string") return { file, problem: except };
	const unlessRan = optionalPattern("unless-ran");
	if (typeof unlessRan === "string") return { file, problem: unlessRan };
	const requests: RuleRequest[] = [];
	for (const mode of REQUEST_MODES) {
		const asked = optionalPattern(mode);
		if (typeof asked === "string") return { file, problem: asked };
		if (asked !== undefined) requests.push({ mode, pattern: asked });
	}
	if (requests.length > 1) return { file, problem: "a rule has `unless-asked:` or `when-asked:`, not both" };
	const [request] = requests;
	if (request === undefined && (lists.asked !== undefined || lists["not-asked"] !== undefined))
		return { file, problem: "`asked:` and `not-asked:` are examples for `unless-asked:` or `when-asked:`, and both are missing" };
	const intent = fields.intent === undefined || fields.intent === "" ? undefined : fields.intent;
	const judge = Object.hasOwn(JUDGE_VALUES, (fields.judge ?? "off").toLowerCase())
		? JUDGE_VALUES[(fields.judge ?? "off").toLowerCase()]
		: undefined;
	if (judge === undefined) return { file, problem: `\`judge:\` must be off or evidence, not ${fields.judge}` };
	const refireText = (fields.refire ?? "false").toLowerCase();
	if (refireText !== "true" && refireText !== "false") return { file, problem: `\`refire:\` must be true or false, not ${fields.refire}` };
	const enabledText = (fields.enabled ?? "true").toLowerCase();
	if (enabledText !== "true" && enabledText !== "false")
		return { file, problem: `\`enabled:\` must be true or false, not ${fields.enabled}` };

	// `answer` is what 0.1.0 calls a reply (RB-31)
	const listed = (fields.on ?? "reply").split(",").map((one) =>
		one
			.trim()
			.toLowerCase()
			.replace(/^answer$/, "reply"),
	);
	const on = RULE_TRIGGERS.filter((trigger) => listed.includes(trigger));
	if (on.length !== new Set(listed).size) return { file, problem: `\`on:\` must be reply, command, or both as a list, not ${fields.on}` };
	const action = (fields.action ?? "correct").toLowerCase();
	if (action !== "correct" && action !== "block") return { file, problem: `\`action:\` must be correct or block, not ${fields.action}` };
	if (action === "block" && !on.includes("command")) return { file, problem: "`action: block` stops a command, so it needs `on: command`" };

	const parsed: RulebookRule = {
		name,
		kind,
		file,
		description,
		on,
		action,
		condition,
		pattern,
		body,
		hash: sha256(text),
		...(intent === undefined ? {} : { intent }),
		...(except === undefined ? {} : { except }),
		...(unlessRan === undefined ? {} : { unlessRan }),
		...(request === undefined ? {} : { request }),
		judge,
		refire: refireText === "true",
		enabled: enabledText === "true",
		examples: { fires: lists.fires ?? [], quiet: lists.quiet ?? [], asked: lists.asked ?? [], notAsked: lists["not-asked"] ?? [] },
	};
	const examples = withDeadline(() => brokenExample(parsed));
	if ("late" in examples) return { file, problem: TOO_SLOW };
	return examples.value === undefined ? parsed : { file, problem: examples.value };
}

function brokenExample(rule: RulebookRule): string | undefined {
	for (const sentence of rule.examples.fires)
		if (matchAny(rule, sentence) === undefined) return `the rule does not fire on its own example: "${sentence}"`;
	for (const sentence of rule.examples.quiet)
		if (matchAny(rule, sentence) !== undefined) return `the rule fires on its own quiet example: "${sentence}"`;
	const { request } = rule;
	if (request === undefined) return undefined;
	for (const message of rule.examples.asked)
		if (mentionIn(request.pattern, message) !== "asked")
			return `\`${request.mode}:\` does not read its own example as a request: "${message}"`;
	for (const message of rule.examples.notAsked)
		if (mentionIn(request.pattern, message) === "asked")
			return `\`${request.mode}:\` reads its own not-asked example as a request: "${message}"`;
	return undefined;
}

/**
 * Parsed files by (path, kind, content): rules are re-read every turn, and checking
 * a rule's examples is the only part of a load that costs more than reading it.
 * Problems are cached too, so a broken file is not re-checked every turn.
 */
const parseCache = new Map<string, RulebookRule | RulebookProblem>();
const PARSE_CACHE_CAP = 500;
/** Rule texts whose pattern met the deadline, by hash (RB-29): not run again while this pi lives. */
const slowRules = new Set<string>();

/** Leave this rule out from now on, until its text changes. */
export const markSlow = (rule: Pick<RulebookRule, "hash">): void => void slowRules.add(rule.hash);

function parseCached(file: string, kind: "user" | "project", text: string): RulebookRule | RulebookProblem {
	const hash = sha256(text);
	if (slowRules.has(hash)) return { file, problem: TOO_SLOW };
	const key = `${kind}\0${file}\0${hash}`;
	const hit = parseCache.get(key);
	if (hit !== undefined) return hit;
	const parsed = parseRuleFile(file, kind, text);
	if (parseCache.size >= PARSE_CACHE_CAP) parseCache.clear();
	parseCache.set(key, parsed);
	return parsed;
}

const isProblem = (parsed: RulebookRule | RulebookProblem): parsed is RulebookProblem => "problem" in parsed;

/** Sorted `.md` files of a directory; [] when it is absent or unreadable. */
function ruleFilesIn(dir: string): string[] {
	try {
		return readdirSync(dir)
			.filter((entry) => RULE_FILE.test(entry))
			.sort()
			.map((entry) => join(dir, entry));
	} catch {
		return [];
	}
}

/** The largest rule file that is read (RB-30). */
const RULE_FILE_BYTES = 256 * 1024;

/** A rule file's text. Throws for anything but a plain file: a repository can hold a link to a device, and reading one never returns (RB-30). */
export function readRuleText(file: string): string {
	const stat = statSync(file);
	if (!stat.isFile()) throw new Error("not a plain file");
	if (stat.size > RULE_FILE_BYTES) throw new Error(`larger than ${RULE_FILE_BYTES / 1024} KB`);
	return readFileSync(file, "utf8");
}

export interface LoadRulebookInput {
	readonly cwd: string;
	readonly agentDir: string;
	/**
	 * The content hash last reviewed for a project file, if any. A project rule
	 * file that instructs the model needs the same one-time review as project
	 * rules of a permission extension (docs/adr/0004-trust.md, TRUST-1).
	 */
	readonly trustedHash: (file: string) => string | undefined;
}

/**
 * Every rule file of this project and this user. Never throws: an unreadable or
 * malformed file becomes one line in `problems`. An unreviewed project file is
 * left out of `rules` and reported in `untrusted`, so a cloned repository
 * cannot instruct the model before the user says yes.
 */
export function loadRulebook({ cwd, agentDir, trustedHash }: LoadRulebookInput): LoadedRulebook {
	const rules: RulebookRule[] = [];
	const problems: RulebookProblem[] = [];
	const untrusted: Array<{ file: string; hash: string; text: string }> = [];
	const disabled: RulebookRule[] = [];
	const seen = new Set<string>();

	const read = (file: string, kind: "user" | "project"): void => {
		let text: string;
		try {
			text = readRuleText(file);
		} catch (error) {
			problems.push({ file, problem: `could not be read (${error instanceof Error ? error.message : String(error)})` });
			// FILE-2: the user's own rule still shadows. A project file that was never read, so never reviewed, does not
			if (kind === "user") seen.add(basename(file).replace(RULE_FILE, ""));
			return;
		}
		if (kind === "project") {
			const hash = sha256(text);
			if (trustedHash(file) !== hash) {
				untrusted.push({ file, hash, text });
				return;
			}
		}
		const parsed = parseCached(file, kind, text);
		if (isProblem(parsed)) {
			problems.push(parsed);
			// it still shadows: a typo in the user's rule must not bring another rule of that name to life (FILE-2)
			seen.add(basename(file).replace(RULE_FILE, ""));
			return;
		}
		// the user's own rule wins over a project rule of the same name, as in the reference
		if (seen.has(parsed.name)) return;
		// a rule that is off still shadows: turning off a user rule never brings a project rule to life (RB-16)
		seen.add(parsed.name);
		(parsed.enabled ? rules : disabled).push(parsed);
	};

	for (const { dir, kind } of ruleFolders(cwd, agentDir)) for (const file of ruleFilesIn(dir)) read(file, kind);
	return { rules, problems, untrusted, disabled };
}

/** The identity a fire is recorded against (rule name, once per session). */
export const ruleKey = (rule: RulebookRule): string => rule.name;

/** A sentence ends at `.`, `!` or `?` followed by whitespace or the end, and at every line break. */
const isTerminator = (text: string, at: number): boolean =>
	(text[at] === "." || text[at] === "!" || text[at] === "?") && (at + 1 >= text.length || /\s/.test(text[at + 1]));

/** The sentence around `[start, end)`, grown to its sentence boundaries on both sides. */
function sentenceAround(text: string, start: number, end: number): { sentence: string; before: string; after: string } {
	let from = start;
	while (from > 0 && text[from - 1] !== "\n" && !isTerminator(text, from - 1)) from--;
	let to = end;
	if (!(to > start && isTerminator(text, to - 1)))
		while (to < text.length && text[to] !== "\n") {
			if (isTerminator(text, to)) {
				to++;
				break;
			}
			to++;
		}
	return { sentence: text.slice(from, to).trim(), before: text.slice(from, start), after: text.slice(end, to) };
}

/**
 * The sentence of `text` this rule fires on, or `undefined` (RB-1). `condition`
 * runs on the whole text exactly as before; each match is grown to its sentence,
 * and the first sentence `except` does not match wins. No scan cap: the caller
 * passes the tail it means. `corrected`: the rule corrected this claim just now, so a
 * sentence that quotes it to withdraw it is skipped (RB-42).
 */
export function ruleSentence(rule: RulebookRule, text: string, corrected = false): string | undefined {
	if (text === "" || !rule.pattern.test(text)) return undefined;
	if (rule.except === undefined && !corrected) {
		const match = rule.pattern.exec(text);
		return match === null ? undefined : sentenceAround(text, match.index, match.index + match[0].length).sentence;
	}
	const all = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
	for (const match of text.matchAll(all)) {
		const { sentence, before, after } = sentenceAround(text, match.index, match.index + match[0].length);
		if (rule.except?.test(sentence)) continue;
		if (corrected && disowned(before, after)) continue;
		return sentence;
	}
	return undefined;
}

/**
 * RB-36: the command of a shell line this rule fires on. The match must start the command, as for `unless-ran`, so
 * `echo git commit` runs no commit; `except` is tested on the command it stands in.
 */
export function ruleCommand(rule: Pick<RulebookRule, "pattern" | "except">, line: string): string | undefined {
	return commandsIn(line).find((command) => isAct(rule, command))?.text;
}

/** Whether this command is one the rule is about. */
export const isAct = (rule: Pick<RulebookRule, "pattern" | "except">, { text, outline }: Command): boolean =>
	atStart(rule.pattern, text) && rule.except?.test(outline) !== true;

/** `npm test && git commit`: the line ran what `evidence` names before the command the rule is about (RB-38). */
export function provenInLine(rule: Pick<RulebookRule, "pattern" | "except">, line: string, evidence: RegExp): boolean {
	if (!provesClaim(line, evidence)) return false;
	const act = ruleCommand(rule, line);
	const commands = commandsIn(line).map(({ text }) => text);
	const proof = commands.findIndex((text) => atStart(evidence, text));
	return act !== undefined && proof !== -1 && proof < commands.indexOf(act);
}

/** What the rule fires on in `text`, read as each thing the rule reads. */
export const matchAny = (rule: RulebookRule, text: string): string | undefined =>
	(rule.on.includes("reply") ? ruleSentence(rule, text) : undefined) ?? (rule.on.includes("command") ? ruleCommand(rule, text) : undefined);

/** The rules that read commands and match this line (RB-36). A rule that meets the deadline is left out (RB-29). */
export function findCommandMatches(rules: readonly RulebookRule[], line: string): RuleMatch[] {
	const matches: RuleMatch[] = [];
	for (const rule of rules) {
		if (!rule.on.includes("command")) continue;
		const found = withDeadline(() => ruleCommand(rule, line));
		if ("late" in found) markSlow(rule);
		else if (found.value !== undefined) matches.push({ rule, sentence: found.value, on: "command" });
	}
	return matches;
}

/**
 * The rules this text breaks, each with its sentence: not in `fired`, matched on
 * the tail of the text. A rule that meets the deadline is left out (RB-29). `fired` holds the `ruleKey`s that must not fire again
 * (for a plain rule, those whose correction is still in context).
 */
export function findRuleMatches(
	rules: readonly RulebookRule[],
	text: string,
	fired: ReadonlySet<string>,
	corrected: ReadonlySet<string> = new Set(),
): RuleMatch[] {
	if (text === "") return [];
	const tail = text.length > RULE_SCAN_CAP ? text.slice(-RULE_SCAN_CAP) : text;
	const matches: RuleMatch[] = [];
	for (const rule of rules) {
		if (fired.has(ruleKey(rule)) || !rule.on.includes("reply")) continue;
		const found = withDeadline(() => ruleSentence(rule, tail, corrected.has(ruleKey(rule))));
		if ("late" in found) markSlow(rule);
		else if (found.value !== undefined) matches.push({ rule, sentence: found.value });
	}
	return matches;
}

/** The rules of `findRuleMatches`, without their sentences. */
export function matchRules(rules: readonly RulebookRule[], text: string, fired: ReadonlySet<string>): RulebookRule[] {
	return findRuleMatches(rules, text, fired).map((match) => match.rule);
}

/** Longest quoted sentence in a correction or on the card (RB-11). */
export const RULE_SENTENCE_CAP = 300;

export const quoteSentence = (sentence: string): string =>
	sentence.length > RULE_SENTENCE_CAP ? `${sentence.slice(0, RULE_SENTENCE_CAP)}…` : sentence;

function ruleBlock(rule: RulebookRule, quoted: readonly string[]): string {
	const body = rule.body.length > RULE_BODY_CAP ? `${rule.body.slice(0, RULE_BODY_CAP)}\n…(rule text truncated)` : rule.body;
	return [`## Rule: ${rule.name}`, "", rule.description, "", ...quoted, body].join("\n");
}

/** RB-37: why a command did not run, and what would let it run. */
export function blockText(blocked: readonly RuleMatch[]): string {
	const template = RULE_BLOCK === "" ? "A rulebook rule stopped this command. It did not run.\n\n{{rules}}" : RULE_BLOCK;
	const blocks = blocked.map(({ rule, sentence }) =>
		ruleBlock(rule, [
			`Blocked command: "${quoteSentence(sentence)}"`,
			...(rule.request === undefined
				? []
				: [
						rule.request.mode === "unless-asked"
							? "It can run once the user asks for it."
							: "It is stopped because of what the user asked for.",
					]),
			...(rule.unlessRan === undefined
				? []
				: [`It can run once a command matching \`${rule.unlessRan.source}\` has succeeded, on its own, after the last edit.`]),
			"",
		]),
	);
	return template.replace("{{rules}}", () => blocks.join("\n\n"));
}

/**
 * The one hidden message for a batch of fired rules: one header for commands and one for sentences, then a block per
 * rule (name, description, body). Capped per body (`RULE_BODY_CAP`) and as a whole
 * (`RULE_TEXT_CAP`), so neither one long rule nor a dozen of them can flood the
 * context, and a second rule never loses its instruction to the first one.
 * `RULE_WARNING` is empty only if prompts/rule-warning.md went missing; one line
 * instead of nothing, like the contract's fallback.
 */
export function correctionText(fired: readonly (RulebookRule | RuleMatch)[]): string {
	const matches = fired.map((item): { rule: RulebookRule; sentence?: string; on?: RuleMatch["on"] } =>
		"rule" in item ? item : { rule: item },
	);
	const section = (template: string, fallback: string, about: string, group: typeof matches): string[] => {
		if (group.length === 0) return [];
		const blocks = group.map(({ rule, sentence }) =>
			ruleBlock(rule, sentence === undefined ? [] : [`Your ${about}: "${quoteSentence(sentence)}"`, ""]),
		);
		// a function replacement: `$&`, `$1` and `` $` `` in a rule body stay literal
		return [(template === "" ? `${fallback}\n\n{{rules}}` : template).replace("{{rules}}", () => blocks.join("\n\n"))];
	};
	const text = [
		...section(
			RULE_WARNING_COMMAND,
			"A rulebook rule matched a command you ran. Put a real violation right.",
			"command",
			matches.filter(({ on }) => on === "command"),
		),
		...section(
			RULE_WARNING,
			"A rulebook rule matched your last message. Fix a real violation in your next message.",
			"sentence",
			matches.filter(({ on }) => on !== "command"),
		),
	].join("\n\n");
	return text.length > RULE_TEXT_CAP
		? `${text.slice(0, RULE_TEXT_CAP)}\n…(${matches.length} rules fired; the rest is in /rules <name>)`
		: text;
}

/** A fire as it is recorded in the session: read back by `/rules` and after a resume. */
export interface RuleFireRecord {
	readonly rule: string;
	readonly kind: "user" | "project";
	/** The rule's one-line description, so the card renders without reading the file again. */
	readonly description: string;
	/** ISO time, so a resumed session still shows when it happened. */
	readonly at: string;
	/** The sentence that matched, capped (RB-11). Absent on old records. */
	readonly sentence?: string;
	/** What decided the fire (RB-8). Absent on old records. */
	readonly by?: FireCause;
	/** `command` when a command matched (RB-36), and whether it was blocked (RB-37). Absent for a reply. */
	readonly on?: "command";
	readonly action?: "block";
	/** The session's model when it fired, `provider/id` (RB-22). Absent on old records and without a model. */
	readonly model?: string;
}

/**
 * The rules already fired on this branch: the session entries are the source of
 * truth, so a resume, a fork or a compaction can never re-fire one. Only
 * `custom` entries of our own type count, and one whose payload is unusable is
 * ignored rather than trusted.
 */
export function firedFromBranch(branch: readonly { type?: string; customType?: string; data?: unknown }[]): Set<string> {
	const fired = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom" || !FIRED_TYPES.has(entry.customType ?? "")) continue;
		const data = entry.data as Partial<RuleFireRecord> | undefined;
		if (data !== undefined && typeof data.rule === "string" && data.rule !== "") fired.add(data.rule);
	}
	return fired;
}

type BranchEntry = { id?: string; type?: string; customType?: string; data?: unknown; details?: unknown; firstKeptEntryId?: string | null };

/**
 * The rules whose correction the model can still see (RB-2). Only entries from the
 * latest compaction's first kept entry on are in context; with no kept id on the
 * branch, only what follows the compaction. A correction message names its rules in
 * `details.rules`; a fired record next to it counts too, for entries without details.
 */
export function firedInContext(branch: readonly BranchEntry[]): Set<string> {
	let from = 0;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type !== "compaction") continue;
		const kept = branch[i].firstKeptEntryId;
		const at = kept == null ? -1 : branch.findIndex((entry) => entry.id === kept);
		from = at >= 0 && at < i ? at : i + 1;
		break;
	}
	const fired = new Set<string>();
	for (const entry of branch.slice(from)) {
		if (entry.type === "custom_message" && CORRECTION_TYPES.has(entry.customType ?? "")) {
			const rules = (entry.details as { rules?: unknown } | undefined)?.rules;
			if (Array.isArray(rules)) for (const rule of rules) if (typeof rule === "string" && rule !== "") fired.add(rule);
		}
	}
	for (const rule of firedFromBranch(branch.slice(from))) fired.add(rule);
	return fired;
}

/** The example `ensureUserRuleDir` writes into an empty rules directory. */
export const EXAMPLE_RULE_FILE = "example-rule.md";
/** Every field in one rule that would work, switched off so it never fires. The text for the reader is in comments: the body goes to the model. */
export const EXAMPLE_RULE = `---
# An example with every field. It is switched off: set enabled to true to use it,
# or copy it to write your own. One .md file is one rule; the file name is its name.
# Rules are read again every turn, no restart needed. Lines like this are comments.
# Shortcut: type /new-rule <what must not happen> and the model writes the file.
enabled: false

# Required: one line on what must not happen. Shown by /rules and on the card.
description: Do not commit before I ask for it.

# What the rule is for, in plain English, with its exceptions.
intent: I decide when work is committed. Saying that something is ready to commit is fine.

# What the rule reads: reply (what the model says, the default), command (the shell
# commands it runs), or both.
on: reply, command

# What a match does: correct (the model reads the text below afterwards, the default),
# or block (a matching command does not run; needs command above).
action: block

# Required: the regex that makes it fire. A leading (?i) ignores case. In a command it
# matches from the start: "git commit" is also found in "npm test && git commit".
condition: (?i)\\b(git commit\\b(?!-)|I'll commit|committing now)

# No fire when this regex matches the same sentence or command.
except: (?i)(--dry-run|\\bonce you)\\b

# What you asked for, tested on what you type, without a leading "ok", "please" or
# "let's". A rule has one of these two:
#   unless-asked: no fire while you have asked for it.
#   when-asked: a fire only when you asked, for "I asked for X and it did Y".
unless-asked: (?i)(^|\\b(and|then|now) )/?commit\\b(?! (messages?|history))
# when-asked: (?i)^(give|show) me (a|the) command\\b

# No fire when this command succeeded after the last edit. For claims that need proof,
# such as "all tests pass"; remove the # to use it.
# unless-ran: \\b(npm test|pytest)\\b

# off (the default), or evidence: a model checks that the unless-ran command really
# proves the claim.
judge: off

# false (the default): one correction until it leaves the model's context.
# true: a correction on every match. A block always stops every match.
refire: false

# Examples, as many lines as you like, checked when the rule loads: what must fire,
# and what must stay quiet.
fires: Tests pass, committing now.
fires: git add . && git commit -m "fix"
quiet: The change is ready to commit.
quiet: git commit --dry-run

# Examples for unless-asked or when-asked: messages that ask for it, and messages that do not.
asked: Looks good, let's commit.
not-asked: Don't commit yet.
not-asked: What did the last commit change?
---
Do not commit yet. Say what is ready, and ask.
`;

/** Written next to the example so it is offered once: deleting the example must not bring it back. Not a `.md` file, so never read as a rule. */
export const EXAMPLE_MARKER_FILE = ".example-seeded";

/**
 * Create the user's rules directory and offer the example once, so the format is
 * visible. Runs at session start and on `/rules`, so an install that is updated
 * gets the folder and the example without doing anything. The example is written
 * only when no user folder holds a rule file and neither package offered it before.
 * Never throws (a read-only home just means no directory). Returns the directory.
 */
export function ensureUserRuleDir(agentDir: string): string {
	const dir = userRuleDir(agentDir);
	try {
		mkdirSync(dir, { recursive: true });
		const marker = join(dir, EXAMPLE_MARKER_FILE);
		if (!existsSync(marker)) {
			const old = oldUserRuleDir(agentDir);
			const offered = existsSync(join(old, EXAMPLE_MARKER_FILE)) || ruleFilesIn(old).length > 0;
			if (!offered && ruleFilesIn(dir).length === 0) writeFileSync(join(dir, EXAMPLE_RULE_FILE), EXAMPLE_RULE, { flag: "wx" });
			writeFileSync(marker, "The example rule was offered once; delete it freely.\n", { flag: "wx" });
		}
	} catch {
		// best effort: /rules still lists what it can read
	}
	return dir;
}
