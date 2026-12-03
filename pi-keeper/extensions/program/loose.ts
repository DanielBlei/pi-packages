/** Loose patterns that find python scripts and directory moves in any text. */

const ENV_VALUE = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|<>"'=])`;

/** Words of `env`'s own: a flag (with an attached value), a `-C`/`-u` value, or an assignment. No two branches read one word two ways. */
const ENV_WORDS = String.raw`(?:\s+(?:(?:-C|--chdir|-u|--unset)\s+(?!-)${ENV_VALUE}+|-(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|<>"'])*|[A-Za-z_]\w*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|<>"'])*))*`;

/** Where a command word can start for the loose finder: a separator, a shell's `-c "`, or a runner before it. */
const LOOSE_HEAD = String.raw`(?:^|[;&|(\n{]\s*|\b(?:ba|z|da)?sh\s+-[a-z]*c\s+["']|\benv${ENV_WORDS}\s+|\b(?:rtk(?:\s+proxy)?|nice|nohup|time|exec|command|xargs|then|do|else|uv\s+run|poetry\s+run|pipenv\s+run|timeout\s+\S+)\s+|\b[A-Za-z_][A-Za-z0-9_]*=\S*\s+)\s*`;

const LOOSE_PYTHON = String.raw`(?:[A-Za-z0-9_.~\/-]*\/)?(?:i?python[0-9.]*)`;

const QUOTED = String.raw`(?:'([^']*)'|"((?:\\[^]|[^"\\])*)")`;

/** The text of a quoted word matched by QUOTED (single-quoted is as is; double-quoted loses its escapes). */
function dequoted(single: string | undefined, double: string | undefined): string {
	return single ?? (double ?? "").replace(/\\(["\\$`])/g, "$1");
}

/**
 * Python source in the shapes the strict scanner refuses (extra words, redirects, unquoted or `<<-`
 * heredocs, here-strings, `echo … | python3`, `$(…)`, runners). Only for the hazard scan, where finding
 * too much costs a prompt and finding too little runs unread code.
 */
export function looseScripts(command: string): Array<{ script: string; start: number }> {
	const found: Array<{ script: string; start: number }> = [];
	// the offset is the interpreter's own, so the `cd`s in front of it are all before it
	const interpreterAt = (text: string): number => Math.max(new RegExp(LOOSE_PYTHON).exec(text)?.index ?? 0, 0);
	const add = (m: RegExpMatchArray, start = (m.index ?? 0) + interpreterAt(m[0])): void =>
		void found.push({ script: dequoted(m[1], m[2]), start });
	const flags = String.raw`(?:\s+(?!-c\b)-[A-Za-z]+(?:\s+(?!-)[A-Za-z:._]+)?)*`;
	for (const m of command.matchAll(new RegExp(`${LOOSE_HEAD}${LOOSE_PYTHON}${flags}\\s+-[A-Za-z]*c\\s*${QUOTED}`, "g"))) add(m);
	for (const m of command.matchAll(new RegExp(`${LOOSE_HEAD}${LOOSE_PYTHON}[^\\n|;&<]*<<<\\s*${QUOTED}`, "g"))) add(m);
	// here the script comes first: the pipeline starts at `echo`
	for (const m of command.matchAll(
		new RegExp(`\\b(?:echo|printf)\\s+${QUOTED}\\s*\\|\\s*(?:env${ENV_WORDS}\\s+)?${LOOSE_PYTHON}(?![^\\n;&|]*\\s-c)`, "g"),
	))
		add(m, m.index ?? 0);
	const lines = command.split("\n");
	const reads = new RegExp(
		`(?:${LOOSE_HEAD}${LOOSE_PYTHON}(?=[\\s<])[^\\n|]*<<-?|<<-?[^\\n]*\\|\\s*(?:env${ENV_WORDS}\\s+)?${LOOSE_PYTHON})`,
	);
	let offset = 0;
	for (let k = 0; k < lines.length; k++) {
		const line = lines[k] ?? "";
		const start = offset;
		offset += line.length + 1;
		const delimiter = reads.test(line) ? /<<(?!<)-?\s*\\?(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line)?.[2] : undefined;
		if (delimiter === undefined) continue;
		const body: string[] = [];
		const tabbed = line.includes("<<-");
		const closes = (l: string): boolean => (tabbed ? l.replace(/^\t+/, "") : l) === delimiter;
		for (k++; k < lines.length && !closes(lines[k] ?? ""); k++) {
			body.push(lines[k] ?? "");
			offset += (lines[k] ?? "").length + 1;
		}
		offset += (lines[k] ?? "").length + 1;
		// `<<-` strips leading tabs
		found.push({ script: body.map((l) => (tabbed ? l.replace(/^\t+/, "") : l)).join("\n"), start: start + interpreterAt(line) });
	}
	return found;
}

/** A `cd`, `pushd` or `popd` where a command starts, with its options and the word it names. */
const ANY_MOVE =
	/(?=\\?(?:cd|pushd|popd))(?<=(?:^|[;&|(){}\n!]|\b(?:if|elif|while|until|then|do|else|builtin|command|time)\s|\s-[a-z]*c\s+["']|\beval\s+["']|\b[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]*[ \t])[ \t]*)\\?(cd|pushd|popd)(?![^\s;&|)<>"'])(?:[ \t]+(?:--|-[LPe@n]+)(?![^\s;&|)]))*(?:[ \t]+((?:"(?:\\[^]|[^"\\])*"|'[^']*'|\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|\\[^]|[^\s;&|<>()"'`\\])+))?/g;

/** A target under home: the directory walker knows where it is. */
const HOME_TARGET = /^("?)\$(?:HOME|\{HOME\})(?:\/[A-Za-z0-9_.\/-]*)?\1$/;

/** Every directory change written in `text`; one whose target can't be read is a `cd` to an unknown place. */
export function allMoves(text: string): string {
	return [...text.matchAll(ANY_MOVE)]
		.map(([, name = "", target]) => {
			const known = target === undefined ? name === "cd" : HOME_TARGET.test(target) || !/[$`*?[{]/.test(target.replace(/'[^']*'/g, ""));
			const move = !known || name === "popd" ? 'cd "$PK_UNRESOLVED"' : target === undefined ? name : `${name} ${target}`;
			return `${move} && `;
		})
		.join("");
}

/** `env` with a directory of its own, which no `cd` shows. */
export const ENV_CHDIR = /\benv\b[^\n;&|]*\s(?:-[A-Za-z0-9]*C|--chdir)/;

/** A python interpreter as a word of a command. */
export const PYTHON_WORD = /^(?:.*\/)?i?python[0-9.]*$/;

/** The directories the walker finds for the python that runs `script`, or for every python when none names it. */
export function pythonDirs(units: ReadonlyArray<{ unit: string[]; dir: string | undefined }>, script: string): Array<string | undefined> {
	const pythons = units.filter(({ unit }) => unit.some((word) => PYTHON_WORD.test(word)));
	const naming = pythons.filter(({ unit }) => unit.some((word) => word.includes(script.trim())));
	return [...new Set((naming.length > 0 ? naming : pythons).map(({ dir }) => dir))];
}
