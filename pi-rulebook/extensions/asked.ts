/**
 * What the user asked for (docs/adr/0002-rules-and-evidence.md, RB-32 to RB-35): the text they typed, recorded when it
 * is delivered, and whether it asks for something, takes it back, or answers the model's offer. Pi-free, like
 * rulebook.ts. The words it knows are English.
 *
 * Every judgement here fails toward firing: what cannot be read as a request is none.
 */

import { ranFromBranch } from "./evidence.ts";
import type { RuleRequest } from "./rulebook.ts";

/** `customType` of one typed message: `{ text, steer? }`, appended when pi delivers it; `{ typed: false }` for one an extension sent. */
export const ASKED_ENTRY = "pi-rulebook-asked";

/** Longest typed text kept, half from each end: a request stands at the start or the end of a long paste. */
export const ASKED_TEXT_CAP = 8_000;

export const capped = (text: string): string =>
	text.length <= ASKED_TEXT_CAP ? text : `${text.slice(0, ASKED_TEXT_CAP / 2)}\n…\n${text.slice(-ASKED_TEXT_CAP / 2)}`;

/** `asked`, `refused`, or undefined when the text says nothing about it. */
export type Mention = "asked" | "refused" | undefined;

/** Read with a negation in them, but not a refusal. */
const NOT_A_REFUSAL =
	/\b(?:(?:don't|do not) (?:forget|hesitate|be afraid) to|no need to (?:ask|wait)|why (?:not|don't (?:you|we))|not bad)\b/gi;
const NEGATION =
	/\b(?:do not|don't|dont|not|never|no|without|stop|avoid|hold(?: off)?(?: on)?(?: the)?|wait with(?: the)?|\w+n't|cannot)(?=\s|$)/i;
/** What people put in front of a request; without it the action is the first word. Longer phrases first: the first that fits is taken. */
const OPENER =
	/^(?:(?:go ahead and|go on and|feel free to|time to|(?:can|could|would|will) you|(?:you|we) (?:can|may|should)|i (?:want|need) you to|i'd like you to|let us|let's|lets|ok|okay|yes|yep|yeah|sure|great|good|alright|cool|now|so|and|then|just|also|first|finally|actually|please|you|we|go)\s+)+/i;

const CERTAIN_YES =
	/^(?:yes|yep|yeah|yup|y|go|go ahead|go for it|do it|do that|please do|proceed|approved|absolutely|of course)(?: (?:please|thanks|now|go ahead|do it|do that))*$/i;
/** Also said on the way to something else ("ok, what changed?"), so it counts only when the message says nothing more. */
const CASUAL_YES =
	/^(?:ok|okay|k|sure|fine|sounds good|lgtm|that's fine|thanks|please)(?: (?:please|thanks|now|go ahead|do it|do that))*$/i;
const NO = /^(?:no|nope|nah|n|not yet|not now|wait|stop|hold on|later)(?: (?:please|thanks|yet|now))*$/i;

/** Where the model offers something; what follows is the offered action. */
const OFFER =
	/\b(?:(?:shall|should|may|can|could) i|(?:do you |if you |when you |you )?(?:want|like) me to|(?:ok(?:ay)?|ready|happy) (?:for me )?to|say the word and i(?:'ll| will))\s+/gi;
/** The part of an answer that can hold the offer a "yes" replies to: its end. */
const OFFER_CHARS = 1_500;

const plain = (text: string): string => text.replace(/[’‘]/g, "'");

/** The parts of a message that each say one thing. Code blocks and quoted lines are not the user's words. */
function clauses(text: string): string[] {
	return plain(text)
		.replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1[^\n]*$|$(?![\s\S]))/gm, "\n")
		.replace(/^[ \t]*>.*$/gm, "")
		.replace(NOT_A_REFUSAL, " ")
		.split(/[.!?;:,]+(?=\s|$)|\n|\s[—–-]+\s|—|\bbut\b/i)
		.map((clause) => clause.replace(/\s+/g, " ").trim())
		.filter((clause) => clause !== "");
}

/** The clause as written, and from its action on. */
const readings = (clause: string): string[] => [...new Set([clause, clause.replace(OPENER, "")])];

function clauseMention(pattern: RegExp, clause: string): Mention {
	for (const reading of readings(clause)) {
		const match = pattern.exec(reading);
		if (match === null) continue;
		const negation = NEGATION.exec(reading);
		// "commit without asking" asks; "don't commit" does not
		return negation !== null && negation.index < match.index + match[0].length ? "refused" : "asked";
	}
	if (!NEGATION.test(clause)) return undefined;
	const affirmed = clause.replace(NEGATION, " ").replace(/\s+/g, " ").trim();
	return readings(affirmed).some((reading) => pattern.test(reading)) ? "refused" : undefined;
}

/** The actions one sentence offers. */
const offeredIn = (sentence: string): string[] =>
	[...sentence.matchAll(OFFER)].map((offer) => sentence.slice(offer.index + offer[0].length).trim());

/**
 * Whether a bare "yes" to this answer means the action `pattern` names. It replies to the last question, or to the last
 * offer when no question offers anything after it. A sentence with two offers has to mean the action in both.
 */
function offers(pattern: RegExp, answer: string): boolean {
	const end = plain(answer.slice(-OFFER_CHARS)).replace(/[*_`]/g, "");
	const sentences = end.match(/[^\n]+?(?:[.!?]+["')\]]*(?=\s|$)|(?=\n|$))/g) ?? [];
	let actions: string[] = [];
	let asked = false;
	for (const sentence of sentences) {
		const offered = offeredIn(sentence);
		const question = /\?["')\]]*$/.test(sentence);
		// a question takes the "yes" from what came before it, also when it offers nothing; a statement only from a statement
		if (question || (offered.length > 0 && !asked)) actions = offered;
		if (question) asked = offered.length > 0;
	}
	return actions.length > 0 && actions.every((action) => readings(action).some((reading) => pattern.test(reading)));
}

/** RB-33 and RB-34: what one typed message says about the action, the last clause that mentions it deciding. */
export function mentionIn(pattern: RegExp, text: string, answerBefore = ""): Mention {
	const said = clauses(text);
	const offered = answerBefore !== "" && offers(pattern, answerBefore);
	const onlyYes = said.every((clause) => CERTAIN_YES.test(clause) || CASUAL_YES.test(clause));
	let mention: Mention;
	for (const clause of said) {
		const own = clauseMention(pattern, clause);
		if (own !== undefined) mention = own;
		else if (offered && (CERTAIN_YES.test(clause) || (onlyYes && CASUAL_YES.test(clause)))) mention = "asked";
		else if (offered && NO.test(clause)) mention = "refused";
	}
	return mention;
}

type BranchEntry = { type?: string; customType?: string; data?: unknown; message?: unknown };

/** The text blocks of a message with this role; "" for any other entry. */
function textOf(entry: BranchEntry, role: string): string {
	const message = entry.message as { role?: unknown; content?: unknown } | undefined;
	if (entry.type !== "message" || message?.role !== role || !Array.isArray(message.content)) return "";
	return (message.content as Array<{ type?: unknown; text?: unknown }>)
		.flatMap((block) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : []))
		.join("\n");
}

/**
 * Whether the user's request stands on this branch. Compacted entries count too. For `unless-asked` their latest word on
 * the action decides (RB-33); for `when-asked` only the message being worked on, with what steered it since (RB-41).
 * `uses` names the commands that do what was asked: after one succeeded, the next typed message ends the request (RB-39).
 * `timed` runs the match on one message, so a deadline holds for one text and not for the whole branch (RB-29).
 */
export function requestStands(
	branch: readonly BranchEntry[],
	{ mode, pattern }: RuleRequest,
	uses: (command: string) => boolean,
	timed: <T>(run: () => T) => T = (run) => run(),
): boolean {
	let standing = false;
	let used = false;
	let answer = "";
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === ASKED_ENTRY) {
			const { text, steer } = (entry.data ?? {}) as { text?: unknown; steer?: unknown };
			// not typed: new work, which ends a `when-asked` request and says nothing about any other
			if (typeof text !== "string") {
				if (mode === "when-asked" && steer !== true) standing = false;
				continue;
			}
			const before = answer;
			const mention = timed(() => mentionIn(pattern, text, before));
			const lasts: boolean = mode === "when-asked" ? steer === true : !used;
			standing = mention === undefined ? standing && lasts : mention === "asked";
			used = false;
		} else if (entry.type === "custom")
			used ||= standing && ranFromBranch([entry]).some((record) => record.ok && record.command !== undefined && uses(record.command));
		else answer = textOf(entry, "assistant") || answer;
	}
	return standing;
}

interface Waiting {
	readonly text: string;
	readonly typed: boolean;
	/** Sent while no run was going: it is the next user message, whatever pi or an extension made of its text. */
	readonly next: boolean;
	/** Sent into the running work, not after it. */
	readonly steer: boolean;
}

/**
 * RB-32: typed text between pi's `input` event, which has it before skills and templates expand, and its delivery. A
 * queued message can still be taken back, so it says nothing before that.
 */
export class TypedText {
	#waiting: Waiting[] = [];

	input(event: { readonly text: string; readonly source: string; readonly streamingBehavior?: string | undefined }): void {
		// nothing is dropped here: pi sends what was queued during a compaction at once, each as if no run was going
		this.#waiting.push({
			text: event.text,
			typed: event.source !== "extension",
			next: event.streamingBehavior === undefined,
			steer: event.streamingBehavior === "steer",
		});
	}

	/** What is behind a delivered user message, and whether it steers the work going on. No `text`: an extension wrote it. Undefined: it cannot be told. */
	delivered(message: string): { readonly text?: string; readonly steer: boolean } | undefined {
		const found = this.#behind(message);
		if (found === undefined) return undefined;
		this.#waiting.splice(this.#waiting.indexOf(found), 1);
		return found.typed ? { text: found.text, steer: found.steer } : { steer: found.steer };
	}

	#behind(message: string): Waiting | undefined {
		// pi puts notes about resized images below the text of a queued message
		for (const same of [(text: string) => text === message, (text: string) => text !== "" && message.startsWith(`${text}\n\n`)]) {
			const found = this.#waiting.filter(({ text }) => same(text));
			// the same words typed and sent by an extension: the typed one counts last
			if (found.length > 0) return found.find(({ typed }) => !typed) ?? found[0];
		}
		// changed: its text is a skill's or a template's now, or another extension's
		const next = this.#waiting.filter((one) => one.next);
		const expanded = (next.length > 0 ? next : this.#waiting).filter(({ typed, text }) => typed && text.startsWith("/"));
		return expanded.length === 1 ? expanded[0] : next.at(-1);
	}

	clear(): void {
		this.#waiting = [];
	}
}
