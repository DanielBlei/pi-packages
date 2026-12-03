/** Glob matching and expansion. */

import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { lstatOk } from "./paths.ts";

/** Most `*` a glob word may have: more is not expanded or matched (its nested `.*` backtracks for too long). */
export const GLOB_STAR_LIMIT = 8;

export function starCount(word: string): number {
	return word.split("*").length - 1;
}

/** A glob pattern matched against a file name; null patterns match everything (fail closed). */
export function globMatches(glob: string, name: string): boolean {
	return globToRegExp(glob)?.test(name) ?? true;
}

/** A glob that matches the same names ignoring case: each letter becomes both cases (a glob with its own brackets is kept). */
export function caseless(glob: string): string {
	return glob.includes("[") ? glob : glob.replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
}

/** Most files a glob operand may match before it is no longer checked one by one. */
const GLOB_EXPANSION_LIMIT = 2000;

/** `a{b,c}d` as `abd`, `acd`; a word without a valid comma list stays as it is. Null past 256 alternatives. */
function braceAlternatives(word: string, depth = 0): string[] | null {
	const open = word.indexOf("{");
	if (open === -1 || depth > 4) return [word];
	let level = 0;
	let close = -1;
	const commas: number[] = [];
	for (let i = open; i < word.length; i++) {
		const ch = word[i];
		if (ch === "{") level++;
		else if (ch === "}" && --level === 0) {
			close = i;
			break;
		} else if (ch === "," && level === 1) commas.push(i);
	}
	if (close === -1 || commas.length === 0) return [word];
	const bounds = [open, ...commas, close];
	const out: string[] = [];
	for (let k = 0; k < bounds.length - 1; k++) {
		const part = braceAlternatives(word.slice(0, open) + word.slice(bounds[k] + 1, bounds[k + 1]) + word.slice(close + 1), depth + 1);
		if (part === null) return null;
		out.push(...part);
		if (out.length > 256) return null;
	}
	return out;
}

/**
 * The files an unquoted glob operand names, as the shell expands it against
 * `cwd`: `*`, `?` and `[...]` match within one path segment, a leading dot only
 * matches a pattern that starts with a dot, and `{a,b}` expands first. Names
 * that do not exist are not returned (the shell passes the word through then).
 * Null when more than GLOB_EXPANSION_LIMIT names would be read, so the caller
 * can fail closed.
 */
export function expandGlob(word: string, cwd: string, capped = true): string[] | null {
	if (capped && starCount(word) > GLOB_STAR_LIMIT) return null;
	const alternatives = braceAlternatives(word);
	if (alternatives === null) return null;
	const found: string[] = [];
	let visited = 0;
	for (const alternative of alternatives) {
		let paths = [alternative.startsWith("/") ? "/" : ""];
		for (const segment of alternative.split("/").filter((part) => part !== "")) {
			const next: string[] = [];
			const joined = (base: string, name: string): string => (base === "" ? name : base === "/" ? `/${name}` : `${base}/${name}`);
			if (!/[*?[]/.test(segment)) {
				for (const base of paths) next.push(joined(base, segment));
			} else {
				const pattern = globToRegExp(segment, capped);
				if (pattern === null) return null;
				for (const base of paths) {
					let names: string[];
					try {
						names = readdirSync(resolve(cwd, base === "" ? "." : base));
					} catch {
						continue;
					}
					visited += names.length;
					if (visited > GLOB_EXPANSION_LIMIT) return null;
					for (const name of names)
						if ((!name.startsWith(".") || segment.startsWith(".")) && pattern.test(name)) next.push(joined(base, name));
				}
			}
			paths = next;
		}
		found.push(...paths.filter((path) => lstatOk(resolve(cwd, path))));
	}
	return found;
}

/**
 * The bracket expression opening at `glob[start]`: its regex and the index of its `]`; undefined when it is not
 * closed (the `[` is then a literal). A `]` first (also after `!` or `^`) is a member. A form with no exact
 * regex (`[:class:]`, `[=e=]`, `[.e.]`, a backslash, a backwards range) matches any one character: wider than
 * the shell, never narrower.
 */
function bracketAt(glob: string, start: number): { source: string; end: number } | undefined {
	let i = start + 1;
	const negated = glob[i] === "!" || glob[i] === "^";
	if (negated) i++;
	const literal = (ch: string): string => (/[\\\]\[^-]/.test(ch) ? `\\${ch}` : ch);
	const first = i;
	let members = "";
	let any = false;
	while (i < glob.length && (glob[i] !== "]" || i === first)) {
		const ch = glob[i] as string;
		const kind = glob[i + 1] ?? "";
		if (ch === "[" && kind !== "" && ":=.".includes(kind)) {
			const close = glob.indexOf(`${kind}]`, i + 2);
			if (close !== -1) {
				any = true;
				i = close + 2;
				continue;
			}
		}
		const high = glob[i + 1] === "-" && glob[i + 2] !== "]" ? glob[i + 2] : undefined;
		if (ch === "\\" || high === "\\" || high === "[" || (high !== undefined && high < ch)) any = true;
		if (high === undefined) {
			members += literal(ch);
			i++;
		} else {
			members += `${literal(ch)}-${literal(high)}`;
			i += 3;
		}
	}
	if (glob[i] !== "]") return undefined;
	return { source: any ? "." : `[${negated ? "^" : ""}${members}]`, end: i };
}

/** `glob` matches `name` for certain: for exclusions, where a wider reading would skip a file the search reads. */
export function surelyMatches(glob: string, name: string): boolean {
	for (let i = 0; i < glob.length; i++) {
		if (glob[i] !== "[") continue;
		const bracket = bracketAt(glob, i);
		if (bracket === undefined) continue;
		if (bracket.source === ".") return false;
		i = bracket.end;
	}
	return globToRegExp(glob)?.test(name) ?? false;
}

export function globToRegExp(glob: string, capped = true): RegExp | null {
	if (capped && starCount(glob) > GLOB_STAR_LIMIT) return null;
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		// a run of stars is one `.*`: each extra one only adds backtracking
		if (ch === "*") {
			if (glob[i - 1] !== "*") source += ".*";
		} else if (ch === "?") source += ".";
		else {
			const bracket = ch === "[" ? bracketAt(glob, i) : undefined;
			if (bracket === undefined) source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
			else {
				source += bracket.source;
				i = bracket.end;
			}
		}
	}
	try {
		return new RegExp(`^${source}$`);
	} catch {
		return null;
	}
}
