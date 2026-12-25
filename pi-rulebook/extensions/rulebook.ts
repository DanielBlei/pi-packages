/**
 * The rulebook: behaviour rules that fire only when the model goes off-script.
 *
 * A rule lives in a Markdown file with a small frontmatter block: a one-line
 * `description`, one regex `condition`, and a body that is the correction. The
 * body never enters the prompt, so a rule costs no context until it matches the
 * model's finished answer (`turn_end` in keeper/session-events.ts). This is the point of the
 * module: the contract and the mode prompts are paid for on every request and
 * dilute as they grow; a rule is paid for once, on the turn it catches.
 *
 * The rule file shape (description + condition + body), once-per-session by
 * rule name, and skipping an uncompilable pattern with a warning are ideas from
 * oh-my-pi's rulebook (https://github.com/can1357/oh-my-pi, MIT); no code was
 * taken. This module is the warn path only: match the finished text,
 * deliver ONE hidden correction, record the fire, never interrupt the stream
 * and never touch a tool call.
 *
 * Deliberately free of pi types and of pi imports (like project-rules/), so
 * every rule in it is unit-tested with plain strings and temp dirs. That is also
 * why the frontmatter is split by hand instead of with pi's YAML parser: v1
 * accepts one flat `key: value` per line and one condition per rule.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { mentionIn } from "./asked.ts";
import { TOO_SLOW, withDeadline } from "./deadline.ts";
import { oldUserRuleDir, ruleFolders, userRuleDir } from "./paths.ts";
import { RULE_WARNING } from "./prompts.ts";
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

export type RuleOutcome = "acted" | "no action" | "replied" | "no chance" | "aborted";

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

/** How many fires in one run may ask for a continuation (see session-events.ts, turn_end). */
export const RULES_PER_RUN_CAP = 2;

export interface RulebookRule {
	/** The file name without `.md`; the identity for once-per-session and for `/rules`. */
	readonly name: string;
	/** Where it came from: the user's own directory, or the project's (reviewed once). */
	readonly kind: "user" | "project";
	readonly file: string;
	readonly description: string;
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
	/** Tested on what the user typed: a request that stands means no fire (RB-32 to RB-34). */
	readonly unlessAsked?: RegExp;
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

/** A rule that matched, with the sentence that matched it (RB-1, RB-11). */
export interface RuleMatch {
	readonly rule: RulebookRule;
	readonly sentence: string;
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
	const unlessAsked = optionalPattern("unless-asked");
	if (typeof unlessAsked === "string") return { file, problem: unlessAsked };
	if (unlessAsked === undefined && (lists.asked !== undefined || lists["not-asked"] !== undefined))
		return { file, problem: "`asked:` and `not-asked:` are examples for `unless-asked:`, which is missing" };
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

	const on = (fields.on ?? "answer").toLowerCase();
	if (on !== "answer") return { file, problem: `\`on:\` must be answer, not ${fields.on}` };

	const parsed: RulebookRule = {
		name,
		kind,
		file,
		description,
		condition,
		pattern,
		body,
		hash: sha256(text),
		...(intent === undefined ? {} : { intent }),
		...(except === undefined ? {} : { except }),
		...(unlessRan === undefined ? {} : { unlessRan }),
		...(unlessAsked === undefined ? {} : { unlessAsked }),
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
		if (ruleSentence(rule, sentence) === undefined) return `the rule does not fire on its own example: "${sentence}"`;
	for (const sentence of rule.examples.quiet)
		if (ruleSentence(rule, sentence) !== undefined) return `the rule fires on its own quiet example: "${sentence}"`;
	const { unlessAsked } = rule;
	if (unlessAsked === undefined) return undefined;
	for (const message of rule.examples.asked)
		if (mentionIn(unlessAsked, message) !== "asked") return `\`unless-asked:\` does not read its own example as a request: "${message}"`;
	for (const message of rule.examples.notAsked)
		if (mentionIn(unlessAsked, message) === "asked") return `\`unless-asked:\` reads its own not-asked example as a request: "${message}"`;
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
function sentenceAround(text: string, start: number, end: number): string {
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
	return text.slice(from, to).trim();
}

/**
 * The sentence of `text` this rule fires on, or `undefined` (RB-1). `condition`
 * runs on the whole text exactly as before; each match is grown to its sentence,
 * and the first sentence `except` does not match wins. No scan cap: the caller
 * passes the tail it means.
 */
export function ruleSentence(rule: RulebookRule, text: string): string | undefined {
	if (text === "" || !rule.pattern.test(text)) return undefined;
	if (rule.except === undefined) {
		const match = rule.pattern.exec(text);
		return match === null ? undefined : sentenceAround(text, match.index, match.index + match[0].length);
	}
	const all = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
	for (const match of text.matchAll(all)) {
		const sentence = sentenceAround(text, match.index, match.index + match[0].length);
		if (!rule.except.test(sentence)) return sentence;
	}
	return undefined;
}

/**
 * The rules this text breaks, each with its sentence: not in `fired`, matched on
 * the tail of the text. A rule that meets the deadline is left out (RB-29). `fired` holds the `ruleKey`s that must not fire again
 * (for a plain rule, those whose correction is still in context).
 */
export function findRuleMatches(rules: readonly RulebookRule[], text: string, fired: ReadonlySet<string>): RuleMatch[] {
	if (text === "") return [];
	const tail = text.length > RULE_SCAN_CAP ? text.slice(-RULE_SCAN_CAP) : text;
	const matches: RuleMatch[] = [];
	for (const rule of rules) {
		if (fired.has(ruleKey(rule))) continue;
		const found = withDeadline(() => ruleSentence(rule, tail));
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

/**
 * The one hidden message for a batch of fired rules: ONE header, then a block per
 * rule (name, description, body). Capped per body (`RULE_BODY_CAP`) and as a whole
 * (`RULE_TEXT_CAP`), so neither one long rule nor a dozen of them can flood the
 * context, and a second rule never loses its instruction to the first one.
 * `RULE_WARNING` is empty only if prompts/rule-warning.md went missing; one line
 * instead of nothing, like the contract's fallback.
 */
export function correctionText(fired: readonly (RulebookRule | RuleMatch)[]): string {
	const matches = fired.map((item): { rule: RulebookRule; sentence?: string } => ("rule" in item ? item : { rule: item }));
	const template =
		RULE_WARNING === ""
			? "A rulebook rule matched your last message. Fix a real violation in your next message.\n\n{{rules}}"
			: RULE_WARNING;
	const blocks = matches.map(({ rule, sentence }) => {
		const body = rule.body.length > RULE_BODY_CAP ? `${rule.body.slice(0, RULE_BODY_CAP)}\n…(rule text truncated)` : rule.body;
		const quoted = sentence === undefined ? [] : [`Your sentence: "${quoteSentence(sentence)}"`, ""];
		return [`## Rule: ${rule.name}`, "", rule.description, "", ...quoted, body].join("\n");
	});
	// a function replacement: `$&`, `$1` and `` $` `` in a rule body stay literal
	const text = template.replace("{{rules}}", () => blocks.join("\n\n"));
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
/** The example's condition: a marker no answer contains, so the example never fires. */
export const EXAMPLE_RULE_CONDITION = "\\bEXAMPLE_RULE_PLACEHOLDER_NEVER_MATCHES\\b";
export const EXAMPLE_RULE = `---
description: Example only, never fires. Copy it to write your own rule.
condition: ${EXAMPLE_RULE_CONDITION}
# Optional (remove the # to use one):
# intent: What the rule is for, in plain English, with its exceptions.
# except: (?i)\\b(not|never)\\b
# unless-ran: \\b(npm test|pytest)\\b
# unless-asked: (?i)^deploy\\b
# judge: off
# refire: false
# fires: A sentence that must fire.
# quiet: A sentence that must stay quiet.
---
This is a dummy rule. Its condition matches a placeholder word, so it never fires.
Delete it or edit it.

How to write a rule:

1. Make one .md file per rule in this folder (for all your projects), or in
   <project>/.pi/rulebook/ (for one project; you review it once).
2. The frontmatter has two lines:
   description: one line on what must not happen (shown by /rules and on the card)
   condition: a JavaScript regex matched against the end of the model's answer.
   A leading (?i) makes it case-insensitive. For example: (?i)\\bshould work\\b
3. This text, below the frontmatter, is the correction the model receives when the
   condition matches. Say what to do instead.
4. A rule fires once while its correction is in the model's context (again after a
   compaction drops it). Rules are re-read every turn: no restart needed.
5. The optional fields: except (a regex tested on the matched sentence; a match
   means no fire), unless-ran (a command that proves the claim: no fire when it
   succeeded after the last edit), unless-asked (a regex on what you type: no fire
   when you asked for it), judge: evidence (a model checks that the command
   that ran really proves the claim), intent (the rule's purpose, for the judge),
   refire (fire on every match), fires and quiet (example sentences, checked on load).

Shortcut: type /new-rule <what must not happen> and the model writes the file for you.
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
