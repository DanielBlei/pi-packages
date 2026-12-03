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

/** A command string: unlike a path it may hold `$`, escapes and newlines. */
const COMMAND = String.raw`(["'\`])((?:(?!\1)[^\\]|\\[\s\S])*)\1`;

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

/** `text` with an unknown value appended, quoted to fit where it lands in the shell line. */
function withUnknown(text: string): string {
	let quote = "";
	for (let k = 0; k < text.length; k++) {
		const c = text[k] ?? "";
		if (c === "\\" && quote !== "'") k++;
		else if (quote === "" && (c === "'" || c === '"')) quote = c;
		else if (c === quote) quote = "";
	}
	return text + (quote === "'" ? `'${UNKNOWN}'` : quote === '"' ? "$PK_UNRESOLVED" : UNKNOWN);
}

function unescaped(body: string): string {
	return body.replace(/\\([\s\S])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
}

/** A `+` (perl: `.`) after a literal: more of the string follows. */
const CONCATENATED = /^\s*(\+|\.(?![A-Za-z_]))/;

/**
 * A command string as shell lines: escapes decoded, interpolated and concatenated parts unknown. None when the
 * program itself is unknown, which names no danger (UNKNOWN-2).
 */
function shellLines(quote: string, body: string, rest: string): string[] {
	const interpolation = quote === "`" ? /\$\{[^}]*\}/ : quote === '"' ? /#\{[^}]*\}/ : undefined;
	const parts = interpolation === undefined ? [body] : body.split(interpolation);
	const concatenated = CONCATENATED.test(rest);
	if (concatenated) parts.push("");
	let line = "";
	for (const [k, part] of parts.entries()) {
		if (k > 0) {
			if (!/^\s*\S+\s/.test(line)) return concatenated && parts.length === 2 ? [line] : [];
			line = withUnknown(line);
		}
		line += unescaped(part);
	}
	// the literal start alone still names what it names: `"git push" + extra`
	return concatenated && parts.length === 2 ? [line, unescaped(body)] : [line];
}

/** One literal argument as a shell word; an interpolated one is unknown. */
function argumentWord(quote: string, body: string): string {
	return quote !== "'" && /\$\{?[A-Za-z_]|#\{/.test(body) ? UNKNOWN : word(unescaped(body));
}

/** An array argument: quoted elements and one level of `a[0]` are taken whole. */
const ARRAY = /^\s*,\s*\[((?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|\[[^[\]]*\]|[^\]["'`])*)\]/;

/**
 * The arguments after a program: an array, or further arguments. One that isn't a literal is unknown; a bare name
 * counts only when the program takes its arguments that way (`system("rm", f)`, not `exec("ls -l", options)`).
 */
function argumentsAfter(rest: string, bare: boolean): string[] {
	// a `]` inside a quoted element doesn't close the array; a shape ARRAY can't follow ends at the first `]`
	const array = ARRAY.exec(rest) ?? /^\s*,\s*\[([^\]]*)\]/.exec(rest);
	if (array !== null) {
		return [...(array[1] ?? "").matchAll(new RegExp(String.raw`${COMMAND}|[^\s,][^,]*`, "g"))].map((a) =>
			a[1] === undefined ? UNKNOWN : argumentWord(a[1], a[2] ?? ""),
		);
	}
	const args: string[] = [];
	// an options object (`{ cwd: … }`, `chdir: …`) and a callback are not arguments
	const next = new RegExp(String.raw`^\s*,\s*(?:${COMMAND}|[$@]?[A-Za-z_][\w.]*(?![\w.]|\s*[:(=]))`);
	for (let at = rest, m = next.exec(at); m !== null; at = at.slice(m[0].length), m = next.exec(at)) {
		if (m[1] !== undefined) args.push(argumentWord(m[1], m[2] ?? ""));
		else if (bare) args.push(UNKNOWN);
		else break;
	}
	return args;
}

function commandLines(script: string, interpreter: string): string[] {
	const lines: string[] = [];
	for (const m of script.matchAll(new RegExp(String.raw`${EXEC}\s*\(?\s*${COMMAND}`, "g"))) {
		const rest = script.slice(m.index + m[0].length);
		const [program, ...alone] = shellLines(m[1] ?? "", m[2] ?? "", rest);
		if (program === undefined) continue;
		// `spawn("git", ["push", "origin"])`, `system("git", "push")`: the words after the program
		lines.push([program, ...argumentsAfter(rest, !/\s/.test(program.trim()))].join(" "), ...alone);
	}
	// perl and ruby backquotes run a command
	const quoted = interpreter === "perl" || interpreter === "ruby" ? /(?:^|[=;(,]\s*)`([^`]+)`/g : /(?:^|[=;(,]\s*)`([^`$#{}]+)`/g;
	for (const m of script.matchAll(quoted)) lines.push(...(interpreter === "ruby" ? shellLines('"', m[1] ?? "", "") : [m[1] ?? ""]));
	return lines;
}

function effects(typed: string, interpreter: string): string[] {
	const script = expandHomeSpellings(typed);
	const lines: string[] = [];
	const removed = calls(script, REMOVE);
	for (const { first } of removed) lines.push(`rm -r -- ${first === undefined ? UNKNOWN : word(first)}`);
	// a remover that is named but never called here (an alias, `const r = fs.rmSync`) has an unknown target
	if (removed.length === 0 && /\b(rmSync|rmdirSync|unlinkSync|rmtree|rm_rf|remove_entry|Deno\.remove)\b/.test(script))
		lines.push(`rm -r -- ${UNKNOWN}`);
	for (const { first, second } of calls(script, MOVE))
		lines.push(`mv -- ${first === undefined ? UNKNOWN : word(first)} ${second === undefined ? UNKNOWN : word(second)}`);
	for (const { first } of calls(script, WRITE)) if (first !== undefined) lines.push(`touch -- ${word(first)}`);
	for (const { second } of calls(script, COPY)) if (second !== undefined) lines.push(`touch -- ${word(second)}`);
	for (const { first } of calls(script, MKDIR)) if (first !== undefined) lines.push(`mkdir -p -- ${word(first)}`);
	for (const { first } of calls(script, READ)) if (first !== undefined) lines.push(`cat -- ${word(first)}`);
	// `File.open(p, "w")`, perl `open(F, ">", p)` and `open(F, ">p")`
	for (const m of script.matchAll(new RegExp(String.raw`File\.open\s*\(\s*${LITERAL}\s*,\s*["'][wa]`, "g")))
		lines.push(`touch -- ${word(m[2] ?? "")}`);
	for (const m of script.matchAll(/open\s*\(?[^,;]*,\s*["']>{1,2}["']\s*,\s*["']([^"'$]+)["']/g))
		lines.push(`touch -- ${word(m[1] ?? "")}`);
	for (const m of script.matchAll(/open\s*\(?[^,;]*,\s*["']>{1,2}\s*([^"'$\s][^"'$]*)["']/g)) lines.push(`touch -- ${word(m[1] ?? "")}`);
	const all = [...lines, ...commandLines(script, interpreter)];
	// `process.chdir(d)`, `Dir.chdir`, perl `chdir` and a `cwd: d` option move where those effects land:
	// each is also judged from there
	const moves = [
		...script.matchAll(new RegExp(String.raw`(?:\bchdir\s*\(?|\bcwd\s*:|\bchdir\s*:)\s*(?:${LITERAL}|([^\s,;)}\]]+))`, "g")),
	].map((m) => (m[2] === undefined ? UNKNOWN : word(m[2])));
	return [...all, ...moves.flatMap((move) => all.map((line) => `cd ${move} && ${line}`))];
}

/** The script of a unit that runs inline code (`node -e s`, `perl -ne s`, `deno eval s`), or undefined. */
function inlineScript(unit: readonly string[]): string | undefined {
	const [root = "", ...args] = unit;
	const name = root.slice(root.lastIndexOf("/") + 1);
	if (!/^(node|nodejs|bun|deno|perl|ruby)$/.test(name)) return undefined;
	if (name === "deno") return args[0] === "eval" ? args.slice(1).find((a) => !a.startsWith("-")) : undefined;
	const flag = name === "perl" || name === "ruby" ? /^-[a-zA-Z0-9]*[eE]$/ : /^(-e|-p|--eval|--print)$/;
	const at = args.findIndex((a) => flag.test(a));
	if (at !== -1) return args[at + 1];
	// node and bun also take the code attached: `--eval=code`, `--print=code`
	const attached = args.find((a) => /^--(eval|print)=/.test(a));
	return attached?.slice(attached.indexOf("=") + 1);
}

function unitEffects(unit: readonly string[]): string[] {
	const script = inlineScript(unit);
	return script === undefined ? [] : effects(script, (unit[0] ?? "").slice((unit[0] ?? "").lastIndexOf("/") + 1));
}

/**
 * The hazard lines of every inline one-liner among `units` (a command split into simple commands with their
 * quotes removed), behind the `cd` moves written in front of it. `placed` adds each one in the directory the
 * shared walker puts it (`env -C`, a subshell's `cd`); a one-liner the walker splits otherwise gets all of them.
 */
export function scriptHazardLines(
	units: ReadonlyArray<readonly string[]>,
	placed: ReadonlyArray<{ unit: readonly string[]; dir: string | undefined }> = [],
	cwd?: string,
): string[] {
	const lines: string[] = [];
	const walked = new Map<string, Set<string>>();
	const everywhere = new Set<string>();
	for (const { unit, dir } of placed) {
		if (!/(^|\/)(node|nodejs|bun|deno|perl|ruby)$/.test(unit[0] ?? "")) continue;
		const move = dir === cwd ? "" : `cd ${dir === undefined ? UNKNOWN : word(dir)} && `;
		const key = JSON.stringify(unit);
		walked.set(key, (walked.get(key) ?? new Set()).add(move));
		if (move !== "") everywhere.add(move);
	}
	let moves = "";
	for (const unit of units) {
		if ((unit[0] === "cd" || unit[0] === "pushd") && unit[1] !== undefined) moves += `cd ${word(unit[1])} && `;
		const found = unitEffects(unit);
		const places = new Set([moves, ...(walked.get(JSON.stringify(unit)) ?? everywhere)]);
		for (const move of places) lines.push(...found.map((line) => move + line));
	}
	// a one-liner only the walker reads whole (the loose split cuts a script at `(` and `;`): only where it puts it
	const split = new Set(units.map((unit) => JSON.stringify(unit)));
	for (const [key, places] of walked) {
		if (split.has(key)) continue;
		const found = unitEffects(JSON.parse(key) as string[]);
		for (const move of places) lines.push(...found.map((line) => move + line));
	}
	return [...new Set(lines)];
}
