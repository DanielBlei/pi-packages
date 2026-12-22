/** `if` and `while read` blocks for the expander (BLOCK-1 to BLOCK-4, docs/adr/0006). */

import { PROBLEMS, Refusal } from "./limits.ts";
import { sitesIn, type Redirect, type Unit, type Word } from "./lex.ts";
import {
	LOOP_LIMIT_OPS_BEFORE,
	LOOP_NEXT_OPS,
	checkName,
	firstKind,
	literalOf,
	matchingDone,
	rawOf,
	renderWord,
	type Cx,
	type Mode,
	type RenderSeq,
} from "./render.ts";
import { OUTPUT, otherThanPrinting, pipedIntoReaders } from "./substitution.ts";

type Block = { text: string; next: number };

/** The text after the closing word `units[k]`: `/dev/null` redirects are kept, and a pipe may only lead to readers of text. */
function trailerOf(c: Cx, k: number, to: number): string {
	const u = c.units[k] as Unit;
	const word = u.words[0] as Word;
	const refusal = new Refusal(PROBLEMS.blockTrailer(word.cooked));
	const quiet = u.redirs.every((r) => r.kind === "in" || r.kind === "dup" || r.target?.cooked === "/dev/null");
	if (u.words.length !== 1 || u.start !== word.start || !quiet) throw refusal;
	let last = k;
	while (last < to && c.units[last]?.sepOp === "|") {
		const stage = c.units[++last];
		// a name nobody knows may hold an option
		if (stage?.words.some((w) => sitesIn(c.text, w).some((site) => !c.bound.has(site.name)))) throw refusal;
	}
	if (last >= to || !LOOP_NEXT_OPS.has(c.units[last]?.sepOp ?? "&") || !pipedIntoReaders(c.units, k)) throw refusal;
	return u.redirs
		.filter((r) => r.kind !== "in")
		.map((r) => ` ${c.text.slice(r.start, r.end)}`)
		.join("");
}

/** The text after the block's separator, or none when the caller adds its own. */
function closingOf(c: Cx, k: number, to: number, dropLast: boolean): string {
	const u = c.units[k] as Unit;
	return dropLast && k === to - 1 ? "" : c.text.slice(u.end, u.sepEnd);
}

/** True when the commands of a part start right after its keyword at `k`, or on the next line. */
function opens(c: Cx, k: number): boolean {
	const marker = c.units[k] as Unit;
	return marker.glued === true || marker.sepOp === "\n";
}

/** Renders the `if` at unit `k` as all its parts in a row: any of them may run, and each is judged. */
export function renderIf(
	c: Cx,
	k: number,
	to: number,
	bindings: Map<string, string>,
	mode: Mode,
	prevOp: string,
	dropLast: boolean,
	render: RenderSeq,
): Block {
	if (!LOOP_LIMIT_OPS_BEFORE.has(prevOp)) throw new Refusal(PROBLEMS.ifPosition);
	const marks = [k];
	let depth = 1;
	let end = k;
	while (depth > 0) {
		if (++end >= to) throw new Refusal(PROBLEMS.ifSyntax);
		const kind = firstKind(c, c.units[end] as Unit);
		if (kind === "if") depth++;
		else if (kind === "fi") depth--;
		else if (depth === 1 && ["then", "elif", "else"].includes(kind)) marks.push(end);
	}
	const form = marks.map((mark) => firstKind(c, c.units[mark] as Unit)).join(" ");
	if (!/^if then(?: elif then)*(?: else)?$/.test(form)) throw new Refusal(PROBLEMS.ifSyntax);
	const trailer = trailerOf(c, end, to);
	if ((c.units[end] as Unit).redirs.some((r) => r.kind === "in")) throw new Refusal(PROBLEMS.blockTrailer("fi"));

	const parts = marks.map((mark, n) => {
		const stop = marks[n + 1] ?? end;
		const last = c.units[stop - 1] as Unit;
		if (stop === mark + 1 || !opens(c, mark) || (last.sepOp !== ";" && last.sepOp !== "\n")) throw new Refusal(PROBLEMS.ifSyntax);
		// nothing runs after the last branch of a block that ends the command, so only there a `cd` can mislead nobody
		const free = stop === end && end === c.units.length - 1;
		return render(c, mark + 1, stop, bindings, { body: true, branch: true, noCd: free ? false : mode.noCd || "branch" }, ";", "", true);
	});
	return { text: parts.join("; ") + trailer + closingOf(c, end, to, dropLast), next: end + 1 };
}

/**
 * Renders `while read -r name; do body; done` at unit `k`, fed by a pipe or by `done < file`: what feeds it goes to a
 * `cat`, and the body, which may only print, stands once with OUTPUT for the name.
 */
export function renderWhileRead(
	c: Cx,
	k: number,
	to: number,
	bindings: Map<string, string>,
	mode: Mode,
	prevOp: string,
	dropLast: boolean,
	render: RenderSeq,
): Block {
	const head = c.units[k] as Unit;
	const [, ...raws] = head.words.map((w) => rawOf(c, w));
	const name = raws.at(-1) ?? "";
	if (!/^(?:IFS= )?read (?:-r )?\w+$/.test(raws.join(" ")) || head.redirs.length > 0) throw new Refusal(PROBLEMS.whileForm);
	checkName(c, name);
	if (bindings.has(name)) throw new Refusal(PROBLEMS.rebind(name));
	const marker = c.units[k + 1];
	const end = matchingDone(c, k + 2, to);
	const last = c.units[end - 1];
	if (
		(head.sepOp !== ";" && head.sepOp !== "\n") ||
		marker === undefined ||
		firstKind(c, marker) !== "do" ||
		!opens(c, k + 1) ||
		end <= k + 2 ||
		(last?.sepOp !== ";" && last?.sepOp !== "\n")
	)
		throw new Refusal(PROBLEMS.whileForm);

	const inputs = (c.units[end] as Unit).redirs.filter((r) => r.kind === "in");
	const piped = prevOp === "|";
	if ((!piped && !LOOP_LIMIT_OPS_BEFORE.has(prevOp)) || inputs.length !== (piped ? 0 : 1)) throw new Refusal(PROBLEMS.whileForm);
	let feed = "cat";
	if (!piped) {
		const target = (inputs[0] as Redirect).target;
		const path = target === undefined ? null : literalOf(renderWord(c, target, bindings));
		if (path === null) throw new Refusal(PROBLEMS.inputPath);
		feed = `cat ${path}`;
	}
	const trailer = trailerOf(c, end, to);

	const inner = new Map(bindings).set(name, OUTPUT);
	const body = render(c, k + 2, end, inner, { ...mode, body: true, noCd: "piped" }, ";", "", true);
	const other = otherThanPrinting(body);
	if (other !== undefined) throw new Refusal(PROBLEMS.whileBody(other));
	c.everBound.add(name);
	return { text: `${feed}; ${body}${trailer}${closingOf(c, end, to, dropLast)}`, next: end + 1 };
}
