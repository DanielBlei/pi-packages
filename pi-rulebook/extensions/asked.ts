/**
 * What the user asked for (docs/adr/0002-rules-and-evidence.md, RB-32 to RB-35): the text they typed, recorded when it
 * is delivered, and whether it asks for something, takes it back, or answers the model's offer. Pi-free, like
 * rulebook.ts. The words it knows are English.
 *
 * Every judgement here fails toward firing: what cannot be read as a request is none.
 */

/** `customType` of one typed message: `{ text }`, appended when pi delivers it. */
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
/** What people put in front of a request; without it the action is the first word. */
const OPENER =
	/^(?:(?:ok|okay|yes|yep|yeah|sure|great|good|alright|cool|now|so|and|then|just|also|first|finally|actually|please|you|we|let's|lets|let us|go|go ahead and|go on and|feel free to|time to|(?:can|could|would|will) you|(?:you|we) (?:can|may|should)|i (?:want|need) you to|i'd like you to)\s+)+/i;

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

/** Whether the end of the model's answer offers the action `pattern` names. */
function offers(pattern: RegExp, answer: string): boolean {
	const end = plain(answer.slice(-OFFER_CHARS)).replace(/[*_`]/g, "");
	return [...end.matchAll(OFFER)].some((offer) => {
		const action = (end.slice(offer.index + offer[0].length).split(/[.!?](?=\s|$)|\n/)[0] ?? "").trim();
		return readings(action).some((reading) => pattern.test(reading));
	});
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

/** RB-33: whether the user's latest word on the action, on this branch, is a request. Compacted entries count too. */
export function requestStands(branch: readonly BranchEntry[], pattern: RegExp): boolean {
	let standing = false;
	let answer = "";
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === ASKED_ENTRY) {
			const text = (entry.data as { text?: unknown } | undefined)?.text;
			const mention = typeof text === "string" ? mentionIn(pattern, text, answer) : undefined;
			if (mention !== undefined) standing = mention === "asked";
		} else answer = textOf(entry, "assistant") || answer;
	}
	return standing;
}

interface Waiting {
	readonly text: string;
	readonly typed: boolean;
	/** Sent while no run was going: it is the next user message, whatever pi or an extension made of its text. */
	readonly next: boolean;
}

/**
 * RB-32: typed text between pi's `input` event, which has it before skills and templates expand, and its delivery. A
 * queued message can still be taken back, so it says nothing before that.
 */
export class TypedText {
	#waiting: Waiting[] = [];

	input(event: { readonly text: string; readonly source: string; readonly streamingBehavior?: string | undefined }): void {
		const next = event.streamingBehavior === undefined;
		if (next) this.clear();
		this.#waiting.push({ text: event.text, typed: event.source !== "extension", next });
	}

	/** The typed text behind a delivered user message; undefined when an extension wrote it or it cannot be told. */
	delivered(message: string): string | undefined {
		let at = this.#waiting.findIndex((one) => one.next || one.text === message);
		if (at === -1) {
			// expanded: its text is a skill's or a template's now
			const expanded = this.#waiting.flatMap((one, index) => (one.typed && one.text.startsWith("/") ? [index] : []));
			if (expanded.length !== 1) return undefined;
			at = expanded[0];
		}
		const [found] = this.#waiting.splice(at, 1);
		return found.typed ? found.text : undefined;
	}

	/** The typed text of the prompt that starts a run now. */
	starting(): string | undefined {
		return this.#waiting.find((one) => one.next && one.typed)?.text;
	}

	clear(): void {
		this.#waiting = [];
	}
}
