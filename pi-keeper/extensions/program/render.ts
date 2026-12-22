import { LITERAL_PATH_CHARS, hasSubstitution } from "../bash/tokenizer.ts";
import { PROBLEMS, Refusal, type ExpandOptions } from "./limits.ts";
import { sitesIn, type Redirect, type Site, type Unit, type Word } from "./lex.ts";

const VALUE_CLASS = LITERAL_PATH_CHARS.replace(",=", "");

// a quoted value may hold brackets: it is substituted as is, so an unquoted use of it still refuses
const LITERAL_VALUE = new RegExp(`^(?:([${VALUE_CLASS}]+)|'([${VALUE_CLASS}(){}]+)'|"([${VALUE_CLASS}(){}]+)")$`);

const NAME_FORM = /^[a-z_][a-z0-9_]*$/;

/** Lowercase names with a meaning of their own: zsh ties `path`, `cdpath`, … to the uppercase variables, and tools read the `*_proxy` ones. */
const DENIED_NAMES = new Set([
	"path",
	"cdpath",
	"fpath",
	"manpath",
	"module_path",
	"http_proxy",
	"https_proxy",
	"ftp_proxy",
	"all_proxy",
	"no_proxy",
]);

export const LOOP_LIMIT_OPS_BEFORE = new Set(["", ";", "\n", "&&", "||"]);

export const ASSIGN_PREV_OPS = new Set(["", ";", "\n"]);

export const ASSIGN_NEXT_OPS = new Set([";", "&&", "\n", ""]);

export const LOOP_NEXT_OPS = new Set([";", "&&", "||", "\n", ""]);

/** Builtins an expanded command may not start with: they set variables, run other code or another builtin, or act on the shell itself. */
export const ROOT_BUILTINS = new Set([
	"read",
	"export",
	"unset",
	"declare",
	"typeset",
	"local",
	"readonly",
	"let",
	"eval",
	"source",
	".",
	"set",
	"shift",
	"getopts",
	"mapfile",
	"readarray",
	"command",
	"builtin",
	"exec",
	"wait",
]);

export const KEYWORDS = new Set([
	"for",
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"while",
	"until",
	"do",
	"done",
	"case",
	"esac",
	"select",
	"function",
	"time",
	"coproc",
]);

export const DIR_BUILTINS = new Set(["cd", "pushd", "popd"]);

export const ASSIGN_WORD = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)/;

export function hasOwn(env: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(env, key);
}

/** `text` without its quoted parts and escaped characters: what the shell reads as syntax. An open quote keeps the rest. */
function unquoted(text: string): string {
	return text.replace(/\\[^]|'[^']*'|"(?:[^"\\]|\\[^])*"/g, "");
}

/** Checks of the raw text, before and after expansion. */
export function checkText(text: string): void {
	if (!/^[\x20-\x7e\n\t]*$/.test(text)) throw new Refusal(PROBLEMS.chars);
	if (hasSubstitution(text)) throw new Refusal(PROBLEMS.substitution);
	if (text.includes("<<")) throw new Refusal(PROBLEMS.heredoc);
	if (text.includes("$'") || text.includes('$"')) throw new Refusal(PROBLEMS.dollarQuote);
	if (/\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/.test(text)) throw new Refusal(PROBLEMS.braceOperator);
	if (/[(){}]/.test(unquoted(text.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "")))) throw new Refusal(PROBLEMS.brackets);
	// `IFS=` in front of `read` holds for that `read` alone
	if (/(?:^|[^A-Za-z0-9_])ifs\+?=/i.test(text.replace(/(^|[\s;|])while IFS= read /g, "$1while read "))) throw new Refusal(PROBLEMS.ifs);
}

/** One expansion. `bound`: every name the text assigns or loops over; `everBound`: those rendered so far (a second assignment is refused); `bodies`: loop bodies emitted. */
export interface Cx {
	text: string;
	opts: ExpandOptions;
	units: Unit[];
	bound: Set<string>;
	env: Readonly<Record<string, string | undefined>>;
	bodies: number;
	assignWords: number;
	everBound: Set<string>;
}

export interface Mode {
	body: boolean;
	/** Inside an `if`. */
	branch?: boolean;
	/** Why no command may change the directory here. */
	noCd: false | "piped" | "branch";
}

export function rawOf(c: { text: string }, w: Word): string {
	return c.text.slice(w.start, w.end);
}

/** The keyword a unit starts with, or "". */
export function firstKind(c: { text: string }, u: Unit): string {
	const w = u.words[0];
	const raw = w === undefined ? "" : rawOf(c, w);
	return KEYWORDS.has(raw) ? raw : "";
}

/** The index of the `done` that closes a loop whose body starts at `from`, or -1. */
export function matchingDone(c: Cx, from: number, to: number): number {
	let depth = 1;
	for (let j = from; j < to; j++) {
		const kind = firstKind(c, c.units[j] as Unit);
		if (kind === "for" || kind === "while" || kind === "until") depth++;
		else if (kind === "done" && --depth === 0) return j;
	}
	return -1;
}

/** How many keywords stand in front of the command of a unit: 1 for `then ls`. */
export function keywordsBefore(u: Unit): number {
	const at = u.words.findIndex((w) => !["do", "if", "then", "elif", "else"].includes(w.cooked));
	return at === -1 ? u.words.length : at;
}

export function leadingAssignments(raws: readonly string[]): number {
	let n = 0;
	while (n < raws.length && ASSIGN_WORD.test(raws[n] ?? "")) n++;
	return n;
}

export function checkName(c: Cx, name: string): void {
	if (name === "_") throw new Refusal(PROBLEMS.nameUnderscore);
	// a single capital (`P=/dir`) is no shell or bash special; longer capitals may be, so they stay refused
	if (!NAME_FORM.test(name) && !/^[A-Z]$/.test(name)) throw new Refusal(PROBLEMS.nameForm(name));
	if (hasOwn(c.env, name)) throw new Refusal(PROBLEMS.nameEnv(name));
	if (DENIED_NAMES.has(name)) throw new Refusal(PROBLEMS.nameSpecial(name));
}

/** The literal a value or loop word stands for, or null. */
export function literalOf(raw: string): string | null {
	const m = LITERAL_VALUE.exec(raw);
	const content = m?.[1] ?? m?.[2] ?? m?.[3];
	if (content === undefined || content.startsWith("-")) return null;
	return content;
}

/** Replace `sites` inside [from, to) with their bound values. */
export function renderSpan(c: Cx, from: number, to: number, sites: readonly Site[], bindings: ReadonlyMap<string, string>): string {
	let out = "";
	let at = from;
	for (const site of [...sites].filter((s) => s.start >= from && s.end <= to).sort((a, b) => a.start - b.start)) {
		const value = bindings.get(site.name);
		if (value === undefined) {
			if (c.bound.has(site.name)) throw new Refusal(PROBLEMS.use(site.name));
			// `$y$x` with `$y` left as it is: the value of `x` would become part of the name
			if (c.text[site.end - 1] !== "}" && sites.some((s) => s.start === site.end && /^\w/.test(bindings.get(s.name) ?? "")))
				throw new Refusal(PROBLEMS.joined(site.name));
			continue;
		}
		if (site.start > 0 && c.text[site.start - 1] === "~") throw new Refusal(PROBLEMS.tilde(site.name));
		out += c.text.slice(at, site.start) + value;
		at = site.end;
	}
	return out + c.text.slice(at, to);
}

export function renderWord(c: Cx, w: Word, bindings: ReadonlyMap<string, string>): string {
	return renderSpan(c, w.start, w.end, sitesIn(c.text, w), bindings);
}

function unquote(raw: string): string {
	return raw.replace(/['"\\]/g, "");
}

/** A simple command with its words substituted; the checks that look at the result. */
export function renderUnit(c: Cx, u: Unit, from: number, bindings: ReadonlyMap<string, string>, mode: Mode, prevOp: string): string {
	const sites = [...u.words, ...u.targets].flatMap((w) => sitesIn(c.text, w));
	const inputs = u.redirs.filter((r) => r.kind === "in");
	let text: string;
	if (inputs.length === 0) {
		text = renderSpan(c, from, u.end, sites, bindings);
	} else {
		// `cmd args < path` is judged as `cat path | cmd args`
		if (inputs.length > 1) throw new Refusal(PROBLEMS.inputMany);
		if (prevOp === "|") throw new Refusal(PROBLEMS.inputPipe);
		const redir = inputs[0] as Redirect;
		if (redir.target === undefined) throw new Refusal(PROBLEMS.redirectTarget);
		const path = literalOf(renderWord(c, redir.target, bindings));
		if (path === null) throw new Refusal(PROBLEMS.inputPath);
		const before = renderSpan(c, from, redir.start, sites, bindings).trimEnd();
		const after = renderSpan(c, redir.end, u.end, sites, bindings);
		text = `cat ${path} | ${before === "" ? after.trimStart() : before + after}`;
	}
	const originals = u.words.map((w) => rawOf(c, w));
	const rendered = u.words.map((w) => renderWord(c, w, bindings));
	if (leadingAssignments(rendered) !== leadingAssignments(originals)) throw new Refusal(PROBLEMS.newAssignment);
	u.words.forEach((w, n) => {
		if (rendered[n] !== originals[n] && /^[0-9]$/.test(rendered[n] ?? "") && c.text[w.end] === ">") {
			throw new Refusal(PROBLEMS.digitRedirect);
		}
	});
	c.assignWords += leadingAssignments(rendered);
	if (mode.body) {
		const root = unquote((rendered[0] === "!" ? rendered[1] : rendered[0]) ?? "");
		if (root === "break" || root === "continue") throw new Refusal(PROBLEMS.loopJump(root));
		if (mode.noCd !== false && DIR_BUILTINS.has(root))
			throw new Refusal(mode.noCd === "piped" ? PROBLEMS.loopPipeCd(root) : PROBLEMS.branchCd(root));
		// the walker takes a `mkdir` of the flat text as done, so a later `cd` would count as working
		if (mode.branch === true && mode.noCd !== false && rendered.some((word) => /\bmkdir\b/.test(unquote(word)))) {
			if (c.units.some((unit) => unit.words.some((w) => DIR_BUILTINS.has(w.cooked) || rawOf(c, w).startsWith("$"))))
				throw new Refusal(PROBLEMS.branchMkdir);
		}
	}
	return text;
}

/** Renders units [from, to) with `bindings`; `renderSeq` in glob-loops.ts, handed to the blocks it holds. */
export type RenderSeq = (
	c: Cx,
	from: number,
	to: number,
	bindings: Map<string, string>,
	mode: Mode,
	firstPrevOp: string,
	forcedGap: string | undefined,
	dropLast: boolean,
) => string;
