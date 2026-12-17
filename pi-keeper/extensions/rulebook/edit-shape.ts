/**
 * The shape of pi's edit tool: an `Edit` is one `{ oldText, newText }` pair.
 * Kept free of imports so the rulebook can read edit calls without touching
 * preview code; `preview.ts` re-exports from here for its own callers.
 */

export interface Edit {
	oldText: string;
	newText: string;
}

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

function isEdit(value: unknown): value is Edit {
	const edit = value as Partial<Edit> | null | undefined;
	return typeof edit?.oldText === "string" && typeof edit.newText === "string";
}

/**
 * Edits of an edit call, in every shape pi's edit tool accepts: an
 * `edits` array, `edits` as a JSON string, a single edit object, or
 * legacy top-level `oldText`/`newText`.
 */
export function editsOf(input: unknown): Edit[] | undefined {
	if (input === null || typeof input !== "object") return undefined;
	const args = input as { edits?: unknown; oldText?: unknown; newText?: unknown };
	let raw: unknown = args.edits;
	if (typeof raw === "string") {
		try {
			raw = JSON.parse(raw);
		} catch {
			return undefined;
		}
	}
	const list: unknown[] = Array.isArray(raw) ? [...raw] : isEdit(raw) ? [raw] : [];
	if (typeof args.oldText === "string" && typeof args.newText === "string") list.push({ oldText: args.oldText, newText: args.newText });
	if (!list.every(isEdit)) return undefined;
	return list.map((e) => ({ oldText: normalizeToLF(e.oldText), newText: normalizeToLF(e.newText) }));
}
