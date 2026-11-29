/**
 * What a `node`, `deno`, `perl` or `ruby` one-liner visibly does, written as shell lines that only the
 * hazard checks read, so inline code gets the same answer as the shell command (ADR 0006, CODE-1).
 * A text scan, never an evaluation: literal paths and commands become `rm`, `mv`, `touch`, `cat`, `mkdir`
 * or the command itself; a delete or move whose target it can't name becomes one on `"$PK_UNRESOLVED"`.
 * Anything else it can't read is left out, like unread code anywhere (UNKNOWN-2).
 */
const UNKNOWN = '"$PK_UNRESOLVED"';

const LITERAL = String.raw`(["'\`])((?:(?!\1)[^\\$\n]|\\.)*)\1`;
const REMOVE = String.raw`\b(?:rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|truncate|truncateSync|rmtree|rm_rf|rm_r|rm_f|remove_dir|remove_entry(?:_secure)?|remove_tree|Deno\.remove(?:Sync)?|(?:File|Dir)\.(?:delete|unlink|rmdir))`;
const MOVE = String.raw`\b(?:rename|renameSync|File\.rename|FileUtils\.mv|Deno\.rename(?:Sync)?)`;
const WRITE = String.raw`\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|writeTextFile(?:Sync)?|File\.write|IO\.write|chmod(?:Sync)?|chown(?:Sync)?)`;
const COPY = String.raw`\b(?:cp|cpSync|copyFile(?:Sync)?|symlink(?:Sync)?|link(?:Sync)?|FileUtils\.cp(?:_r)?|FileUtils\.ln(?:_s)?)`;
const MKDIR = String.raw`\b(?:mkdir|mkdirSync|mkdir_p|make_path)`;
const READ = String.raw`\b(?:readFile|readFileSync|createReadStream|readTextFile(?:Sync)?|File\.read|IO\.read|File\.readlines)`;
const EXEC = String.raw`\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|system|popen|Deno\.Command)`;

/** The home directory as these languages spell it, in front of a literal: rewritten to `~` so the path checks see it. */
const HOME = String.raw`(?:require\(\s*["'](?:node:)?os["']\s*\)\.homedir\(\)|os\.homedir\(\)|homedir\(\)|process\.env\.HOME|ENV\[["']HOME["']\]|\$ENV\{["']?HOME["']?\}|Dir\.home|Deno\.env\.get\(["']HOME["']\))`;

function expandHomeSpellings(script: string): string {
	return script
		.replace(new RegExp(String.raw`${HOME}\s*(?:\+|\.|,)\s*(["'\`])/?`, "g"), "$1~/")
		.replace(new RegExp(String.raw`\$\{${HOME}\}`, "g"), "~")
		.replace(new RegExp(String.raw`#\{${HOME}\}`, "g"), "~");
}

/** A path as one shell word; `~` stays outside the quotes so it still means home. */
function word(path: string): string {
	const quote = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;
	if (path === "~") return "~";
	return path.startsWith("~/") ? `~/${quote(path.slice(2))}` : quote(path);
}

/** The first argument of each call of `names`: the literal, or undefined when it isn't one. */
function calls(script: string, names: string): Array<{ first: string | undefined; second: string | undefined }> {
	const found: Array<{ first: string | undefined; second: string | undefined }> = [];
	// perl and ruby call without parentheses: `unlink "x"`, `File.delete $f`
	for (const m of script.matchAll(new RegExp(String.raw`${names}(?![A-Za-z0-9_])(?:\s*\(\s*|\s+(?=["'\`$@]))`, "g"))) {
		const rest = script.slice(m.index + m[0].length);
		const first = new RegExp(`^${LITERAL}`).exec(rest);
		const second = first === null ? null : new RegExp(String.raw`^\s*,\s*\[?\s*${LITERAL}`).exec(rest.slice(first[0].length));
		found.push({ first: first?.[2], second: second?.[2] });
	}
	return found;
}

function commandLines(script: string): string[] {
	const lines: string[] = [];
	for (const m of script.matchAll(new RegExp(String.raw`${EXEC}\s*\(?\s*${LITERAL}`, "g"))) {
		const program = m[2] ?? "";
		// `spawn("git", ["push", "origin"])`, `system("git", "push")`: the literal words after the program
		const rest = script.slice(m.index + m[0].length);
		const list = /^\s*,\s*\[?([^\])]*)/.exec(rest)?.[1] ?? "";
		const args = [...list.matchAll(new RegExp(LITERAL, "g"))].map((a) => word(a[2] ?? ""));
		lines.push([program, ...args].join(" "));
	}
	// perl and ruby backquotes run a command
	for (const m of script.matchAll(/(?:^|[=;(,]\s*)`([^`$#{}]+)`/g)) lines.push(m[1] ?? "");
	return lines;
}

function effects(typed: string): string[] {
	const script = expandHomeSpellings(typed);
	const lines: string[] = [];
	const removed = calls(script, REMOVE);
	for (const { first } of removed) lines.push(`rm -r -- ${first === undefined ? UNKNOWN : word(first)}`);
	// a remover that is named but never called here (an alias, `const r = fs.rmSync`) has an unknown target
	if (removed.length === 0 && /\b(rmSync|rmdirSync|unlinkSync|rmtree|rm_rf|remove_entry|Deno\.remove)\b/.test(script)) lines.push(`rm -r -- ${UNKNOWN}`);
	for (const { first, second } of calls(script, MOVE)) lines.push(`mv -- ${first === undefined ? UNKNOWN : word(first)} ${second === undefined ? UNKNOWN : word(second)}`);
	for (const { first } of calls(script, WRITE)) if (first !== undefined) lines.push(`touch -- ${word(first)}`);
	for (const { second } of calls(script, COPY)) if (second !== undefined) lines.push(`touch -- ${word(second)}`);
	for (const { first } of calls(script, MKDIR)) if (first !== undefined) lines.push(`mkdir -p -- ${word(first)}`);
	for (const { first } of calls(script, READ)) if (first !== undefined) lines.push(`cat -- ${word(first)}`);
	// `File.open(p, "w")`, perl `open(F, ">", p)` and `open(F, ">p")`
	for (const m of script.matchAll(new RegExp(String.raw`File\.open\s*\(\s*${LITERAL}\s*,\s*["'][wa]`, "g"))) lines.push(`touch -- ${word(m[2] ?? "")}`);
	for (const m of script.matchAll(/open\s*\(?[^,;]*,\s*["']>{1,2}["']\s*,\s*["']([^"'$]+)["']/g)) lines.push(`touch -- ${word(m[1] ?? "")}`);
	for (const m of script.matchAll(/open\s*\(?[^,;]*,\s*["']>{1,2}\s*([^"'$\s][^"'$]*)["']/g)) lines.push(`touch -- ${word(m[1] ?? "")}`);
	return [...lines, ...commandLines(script)];
}

/** The script of a unit that runs inline code (`node -e s`, `perl -ne s`, `deno eval s`), or undefined. */
function inlineScript(unit: readonly string[]): string | undefined {
	const [root = "", ...args] = unit;
	const name = root.slice(root.lastIndexOf("/") + 1);
	if (!/^(node|nodejs|bun|deno|perl|ruby)$/.test(name)) return undefined;
	if (name === "deno") return args[0] === "eval" ? args.slice(1).find((a) => !a.startsWith("-")) : undefined;
	const flag = name === "perl" || name === "ruby" ? /^-[a-zA-Z0-9]*[eE]$/ : /^(-e|-p|--eval|--print)$/;
	const at = args.findIndex((a) => flag.test(a));
	return at === -1 ? undefined : args[at + 1];
}

/**
 * The hazard lines of every inline one-liner among `units` (a command split into simple commands with their
 * quotes removed). `prefix` gives the `cd` moves in front of a unit.
 */
export function scriptHazardLines(units: ReadonlyArray<readonly string[]>): string[] {
	const lines: string[] = [];
	let moves = "";
	for (const unit of units) {
		if ((unit[0] === "cd" || unit[0] === "pushd") && unit[1] !== undefined) moves += `cd ${word(unit[1])} && `;
		const script = inlineScript(unit);
		if (script !== undefined) lines.push(...effects(script).map((line) => moves + line));
	}
	return lines;
}
