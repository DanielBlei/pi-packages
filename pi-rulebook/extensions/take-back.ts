/**
 * Whether the model withdraws a claim after a correction (docs/adr/0002-rules-and-evidence.md, RB-42). Pi-free, English.
 * Used only right after the rule's own correction, and in doubt it says no: the rule fires.
 */

const SAID = String.raw`(?:said|claimed|stated|wrote|written|asserted)`;
/** "I claimed", with the claim right behind it. */
const QUOTES = new RegExp(String.raw`(?<!\bas )\bI (?:had |just |wrongly |incorrectly |falsely )*${SAID}\b[^,;]*$`, "i");
const DISOWNS = new RegExp(
	String.raw`\b(?:should(?:n't| not) have ${SAID}|(?:can't|cannot) (?:honestly )?(?:say|claim|state|confirm)|(?:retract|withdraw)(?:ing)?|tak(?:e|ing) back)\b[^,;]*$`,
	"i",
);
const DOUBTS = /\b(?:but|without|nothing|never|not|unsupported|unverified|wrong|no (?:evidence|basis|proof)|\w+n't)\b/i;
const RAN = String.raw`(?:run|ran|test|tested|verify|verified|check|checked)`;
const WITHDRAWS = new RegExp(
	[
		String.raw`^\W*correct(?:ion|ed)\b`,
		String.raw`\b(?:retract|withdraw)(?:ing|ed)?\b`,
		String.raw`\btak(?:e|ing) (?:that|it|this) back\b`,
		String.raw`\b(?:can't|cannot) (?:honestly )?(?:make|support|back up|stand by) (?:that|this|the|such a) (?:claim|statement)\b`,
		String.raw`\bshould(?:n't| not) have ${SAID}\b`,
		String.raw`\b(?:did not|didn't|have not|haven't|never) (?:actually |yet )?${RAN}\b`,
		String.raw`\b(?:ran nothing|nothing was run|no (?:tests|checks|commands) (?:were |was )?(?:run|ran))\b`,
		String.raw`\b(?:unsupported|unverified|no evidence)\b`,
	].join("|"),
	"i",
);

const plain = (text: string): string => text.replace(/[’‘]/g, "'");

/** The sentence `before + claim + after` quotes the claim to withdraw it. */
export const disowned = (before: string, after: string): boolean =>
	DISOWNS.test(plain(before)) || (QUOTES.test(plain(before)) && DOUBTS.test(plain(after)));

/** The reply withdraws something it said, or says that it was not checked. */
export const takesBack = (reply: string): boolean => WITHDRAWS.test(plain(reply).trim());
