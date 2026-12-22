/**
 * Static analyzer for inline python (ADR 0006, CODE-1). Pure module: program/ wires it into the
 * expander, and the rules judge the effects it reports. It answers one question: which literal paths does this script read,
 * list and write, and does it use nothing outside a small allow-list?
 *
 * The script is parsed by python's own `ast` in `python3 -I -S`. The embedded analyzer only
 * parses and walks the tree; it never imports or runs the script. It does import the allowed
 * stdlib modules the script names (from a neutral cwd) to learn which module names the real
 * run could load from the run directory. Everything not on an
 * allow-list is a problem, and every failure (missing interpreter, timeout, bad output) is a
 * problem too. A caller must treat `ok: false` as "ask".
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ANALYZER_SOURCE } from "./python-source.ts";
import { isKeeperTempPath } from "./bash/paths.ts";

export interface PythonEffects {
	/** Literal paths the script reads, exactly as the script names them. */
	reads: string[];
	/** Literal directories or glob patterns the script lists. */
	lists: string[];
	/** Absolute literal paths inside the scratch dir that the script writes. */
	writes: string[];
	/** Glob patterns the script may read: paths built from a loop variable over a listing. Omitted when empty. */
	patterns?: string[];
	/** Literal roots the script walks recursively, only to name what is in them. Omitted when empty. */
	trees?: string[];
	/** Roots of listings whose names reach a path through a comprehension or a named listing: walked for secrets like a piped file list. Omitted when empty. */
	walked?: string[];
}

export type PythonVerdict = { ok: true; effects: PythonEffects; imports: string[] } | { ok: false; problem: string };

export interface AnalyzeOptions {
	/** Directory the script will run in (python puts it first on sys.path). */
	runDir: string;
	/** The session cwd when the script runs elsewhere (after a `cd`): an interpreter inside it stays untrusted. */
	sessionDir?: string;
	/** Scratch dir. Writes are allowed only into it, and into shared temp dirs when `shared`. */
	scratch?: string;
	/** A literal write under any `<temp>/pi-keeper-*` dir passes too; the rules then judge the path itself. */
	shared?: boolean;
	env: Readonly<Record<string, string | undefined>>;
	/** Interpreter name or path. Default `python3`, resolved through `env.PATH`. */
	python?: string;
	timeoutMs?: number;
	/** Accept `while` statements (a session grant). Without it a script whose only problem is a `while` gets `whileNeedsGrant`. */
	allowWhile?: boolean;
	/** The script is a `-c` script fed by a pipe: `sys.stdin` is data it may read. */
	stdinData?: boolean;
	/** `sys.argv`, when every word of it is a literal. Without it a use of `sys.argv` refuses. */
	argv?: readonly string[];
	/** Where python looks for modules first: the script file's directory. Default: the run directory (`-c`, stdin). */
	moduleDir?: string;
	/** Names the same command puts in `moduleDir` before the script runs. */
	created?: readonly string[];
	/** `moduleDir` is not the project's own place for code: any standard module name there counts, also one python loads later. */
	allModules?: boolean;
}

const P = "python: ";

/** Every problem text. Tests assert these exactly. */
export const PYTHON_PROBLEMS = {
	pythonEnv: (key: string) => `${P}${key} in the environment changes what python loads`,
	writesModule: (path: string) => `${P}the script writes ${path}, which it could import`,
	noInterpreter: (name: string) => `${P}no interpreter found: ${name}`,
	interpreterFailed: (detail: string) => `${P}the analyzer failed: ${detail}`,
	timeout: (_detail = "") => `${P}the analyzer timed out`,
	badOutput: (_detail = "") => `${P}the analyzer printed something unexpected`,
	analyzer: (detail: string) => `${P}analyzer error: ${detail}`,
	syntax: (detail: string) => `${P}syntax error: ${detail}`,
	tooComplex: (_detail = "") => `${P}the script is too deeply nested to check`,
	unsupportedSyntax: (node: string) => `${P}${node} syntax is not on the allow-list`,
	unknownImport: (name: string) => `${P}import ${name} is not on the allow-list`,
	starImport: (name: string) => `${P}from ${name} import * is not allowed`,
	relativeImport: (_detail = "") => `${P}relative imports are not allowed`,
	dunder: (name: string) => `${P}the name ${name} contains a double underscore`,
	forbiddenName: (name: string) => `${P}${name} can run or reach arbitrary code`,
	notAllowed: (name: string) => `${P}${name} is not on the allow-list`,
	unknownAttribute: (name: string) => `${P}${name} is not on the allow-list`,
	unknownMethod: (name: string) => `${P}the method .${name}() is not on the allow-list`,
	rebinding: (name: string) => `${P}${name} rebinds a builtin or an import`,
	moduleValue: (name: string) => `${P}the module ${name} is used as a value`,
	effectRef: (name: string) => `${P}${name} is used without being called`,
	attrStore: (name: string) => `${P}assigning to the attribute .${name} is not allowed`,
	kwSplat: (_detail = "") => `${P}** arguments are not allowed`,
	splat: (name: string) => `${P}* arguments are not allowed in ${name}`,
	decorator: (_detail = "") => `${P}decorators and type parameters are not allowed`,
	badArgs: (name: string) => `${P}the arguments of ${name} are not on the allow-list`,
	pathNotLiteral: (name: string) => `${P}the path given to ${name} is computed, so it could be a secret or outside the project`,
	sql: (_detail = "") => `${P}the statement is not one literal read-only SQL statement`,
	handleUse: (name: string) => `${P}${name} may only be bound to a name or used in \`with\`, and that name only to call its own methods`,
	noDatabase: (path: string) => `${P}the database ${path} is not an existing file`,
	openFd: (_detail = "") => `${P}open() of something other than a literal path is not allowed`,
	openMode: (mode: string) => `${P}open() mode ${mode} is not on the allow-list`,
	writeOutsideScratch: (path: string) => `${P}writing ${path} is not inside the scratch directory`,
	writeHandle: (name: string) => `${P}${name} needs a handle opened for writing into the scratch directory`,
	recursion: (name: string) => `${P}${name} walks directories recursively`,
	walkShape: (_detail = "") => `${P}os.walk is analyzed only as \`for root, dirs, files in os.walk(...)\``,
	walkDirs: (name: string) => `${P}${name} steers os.walk: it may be read or filtered, not added to or passed on`,
	withNotOpen: (_detail = "") => `${P}with accepts only open(...) here`,
	importFailed: (detail: string) => `${P}importing an allowed module failed in the analyzer: ${detail}`,
	shadow: (entry: string) => `${P}${entry} in the run directory would shadow a python module`,
	whileNeedsGrant: (_detail = "") => `${P}a \`while\` loop may not end or may fill memory, so it needs the session option`,
	matchWrite: (_detail = "") => `${P}a path derived from a listing match may not be written`,
	badPattern: (pattern: string) => `${P}the pattern ${JSON.stringify(pattern)} is not a plain glob`,
	unbounded: (what: string) => `${P}${what} can run without end or fill memory`,
	formatString: (what: string) =>
		`${P}${what}: format strings are allowed only on a plain string literal without attribute, index or conversion fields`,
	deviceRoot: (path: string) => `${P}${path} is under /dev or /proc`,
	runDirUnreadable: (_detail = "") => `${P}the run directory cannot be read`,
	codingCookie: (_detail = "") => `${P}a coding declaration or BOM changes how the script is decoded`,
	badInterpreter: (name: string) => `${P}the interpreter ${JSON.stringify(name)} is not an accepted name or path`,
	unsafeInterpreter: (path: string) =>
		`${P}the interpreter ${path} lies in the run or scratch directory, a shims directory, or a relative PATH entry`,
	notPython3: (detail: string) => `${P}the interpreter is not Python 3: ${detail}`,
};

/**
 * PEP 263: a coding cookie on line 1 or 2, or a BOM, changes how python decodes the script bytes
 * (utf-7 turns "+ACM-" into a comment marker), while the shell and python3 -c see the text.
 * Every cookie is refused, utf-8 included: the script text is always plain UTF-8 and a script
 * that needs a declaration is one the analyzer cannot vouch for. Line ends are CR, LF and CRLF.
 * The analyzer repeats the check on the raw bytes before it parses, so neither side can be skipped.
 */
const COOKIE_RE = /^[ \t\f]*#.*coding[:=]/;
export function hasCodingCookieOrBom(script: string): boolean {
	const first = script.charCodeAt(0);
	if (first === 0xfeff || first === 0xfffe) return true;
	const lines = script.split(/\r\n|\r|\n/, 2);
	return lines.some((l) => COOKIE_RE.test(l));
}

interface RawOk {
	ok: true;
	reads: string[];
	lists: string[];
	writes: string[];
	patterns: string[];
	trees: string[];
	walked: string[];
	dbs: string[];
	whileSeen: boolean;
	imports: string[];
	closure: string[];
}
type Raw = RawOk | { ok: false; problem: string };

const cache = new Map<string, Raw>();
const CACHE_LIMIT = 256;

function isStringArray(v: unknown): v is string[] {
	return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function problemFromCode(code: string, detail: string): string {
	const fn = (PYTHON_PROBLEMS as Record<string, ((d: string) => string) | undefined>)[code];
	return fn ? fn(detail) : PYTHON_PROBLEMS.analyzer(`${code} ${detail}`);
}

function isFile(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

function isExecutable(file: string): boolean {
	try {
		if (!statSync(file).isFile()) return false;
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Resolution outcome: a path, or the problem that refuses it. */
type Resolved = { path: string } | { problem: string };

const ABS_PATH_RE = /^\/[A-Za-z0-9_./-]+$/;

function resolveInterpreter(name: string, pathEnv: string, runDir: string): Resolved {
	if (name.includes("/")) {
		if (!ABS_PATH_RE.test(name) || name.split("/").includes("..")) return { problem: PYTHON_PROBLEMS.badInterpreter(name) };
		return isExecutable(name) ? { path: name } : { problem: PYTHON_PROBLEMS.noInterpreter(name) };
	}
	if (!/^[A-Za-z0-9_.-]+$/.test(name) || name === "." || name === "..") return { problem: PYTHON_PROBLEMS.badInterpreter(name) };
	for (const dir of pathEnv.split(":")) {
		// Only an absolute entry outside the run directory is trusted. An unsafe entry that holds
		// the interpreter refuses the call; one that does not is skipped.
		const unsafe = !isAbsolute(dir) || inside(resolve(dir), runDir) || inside(realOr(dir), realOr(runDir));
		const file = join(dir === "" ? "." : dir, name);
		if (!isExecutable(unsafe ? resolve(runDir, file) : file)) continue;
		return unsafe ? { problem: PYTHON_PROBLEMS.unsafeInterpreter(file) } : { path: file };
	}
	return { problem: PYTHON_PROBLEMS.noInterpreter(name) };
}

const versionCache = new Map<string, string | { problem: string }>();

/** Asks the interpreter for its version. Cached per file identity: the probe costs a process. */
function interpreterVersion(interpreter: string, pathEnv: string, timeoutMs: number): string | { problem: string } {
	let id: string;
	try {
		const st = statSync(interpreter);
		id = [realpathSync(interpreter), st.mtimeMs, st.size].join("\0");
	} catch {
		return { problem: PYTHON_PROBLEMS.noInterpreter(interpreter) };
	}
	const hit = versionCache.get(id);
	if (hit !== undefined) return hit;
	let answer: string | { problem: string };
	const r = spawnSync(interpreter, ["-I", "-S", "-c", 'import sys; print(sys.version_info[0], sys.version.replace(chr(10), " "))'], {
		timeout: timeoutMs,
		env: { PATH: pathEnv, LC_ALL: "C" },
		cwd: tmpdir(),
		stdio: ["ignore", "pipe", "pipe"],
		encoding: "utf8",
		maxBuffer: 64 * 1024,
	});
	const out = (r.stdout ?? "").trim();
	if (r.error || r.status !== 0) {
		answer = { problem: PYTHON_PROBLEMS.notPython3("it could not report its version") };
	} else if (!/^3 [ -~]{1,200}$/.test(out)) {
		answer = { problem: PYTHON_PROBLEMS.notPython3(out.slice(0, 80) || "no version reported") };
	} else {
		answer = out;
	}
	if (versionCache.size >= CACHE_LIMIT) versionCache.clear();
	versionCache.set(id, answer);
	return answer;
}

const moduleCache = new Map<string, readonly string[]>();

/** The names of the standard library of `interpreter`, or none when it cannot say (before python 3.10). */
function standardModules(interpreter: string, pathEnv: string, timeoutMs: number): readonly string[] {
	const id = realOr(interpreter);
	const hit = moduleCache.get(id);
	if (hit !== undefined) return hit;
	const r = spawnSync(interpreter, ["-I", "-S", "-c", "import sys; print(*sys.stdlib_module_names)"], {
		timeout: timeoutMs,
		env: { PATH: pathEnv, LC_ALL: "C" },
		cwd: tmpdir(),
		stdio: ["ignore", "pipe", "pipe"],
		encoding: "utf8",
		maxBuffer: 64 * 1024,
	});
	const names = r.error || r.status !== 0 ? [] : (r.stdout ?? "").split(/\s+/).filter((name) => name !== "");
	if (moduleCache.size >= CACHE_LIMIT) moduleCache.clear();
	moduleCache.set(id, names);
	return names;
}

function realOr(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

function inside(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	// `..venv` is an ordinary child: only a whole `..` component leaves the parent
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function runAnalyzer(
	script: string,
	interpreter: string,
	scratch: string,
	sharedBases: string,
	runDir: string,
	pathEnv: string,
	timeoutMs: number,
	allowWhile: boolean,
	stdinData: boolean,
	argv: string,
): Raw {
	// Neutral, empty cwd: the analyzer imports allowed modules and must never see the run dir.
	let neutral: string;
	try {
		neutral = mkdtempSync(join(tmpdir(), "pi-keeper-pyan-"));
	} catch (e) {
		return { ok: false, problem: PYTHON_PROBLEMS.interpreterFailed((e as Error).message.slice(0, 200)) };
	}
	let result;
	try {
		result = spawnSync(
			interpreter,
			["-I", "-S", "-c", ANALYZER_SOURCE, scratch, runDir, allowWhile ? "1" : "0", sharedBases, stdinData ? "1" : "0", argv],
			{
				input: script,
				timeout: timeoutMs,
				env: { PATH: pathEnv, LC_ALL: "C" },
				cwd: neutral,
				stdio: ["pipe", "pipe", "pipe"],
				encoding: "utf8",
				maxBuffer: 4 * 1024 * 1024,
			},
		);
	} finally {
		try {
			rmSync(neutral, { recursive: true, force: true });
		} catch {
			// best effort
		}
	}
	if (result.error) {
		const code = (result.error as NodeJS.ErrnoException).code;
		if (code === "ETIMEDOUT") return { ok: false, problem: PYTHON_PROBLEMS.timeout() };
		if (code === "ENOENT" || code === "EACCES") return { ok: false, problem: PYTHON_PROBLEMS.noInterpreter(interpreter) };
		return { ok: false, problem: PYTHON_PROBLEMS.interpreterFailed(result.error.message) };
	}
	if (result.status !== 0) {
		const detail = (result.stderr || `exit ${result.status ?? result.signal}`).trim().split("\n").pop() ?? "";
		return { ok: false, problem: PYTHON_PROBLEMS.interpreterFailed(detail.slice(0, 200)) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		return { ok: false, problem: PYTHON_PROBLEMS.badOutput() };
	}
	if (typeof parsed !== "object" || parsed === null) return { ok: false, problem: PYTHON_PROBLEMS.badOutput() };
	const o = parsed as Record<string, unknown>;
	if (o.ok === false && typeof o.code === "string") {
		return { ok: false, problem: problemFromCode(o.code, typeof o.detail === "string" ? o.detail : "") };
	}
	if (
		o.ok === true &&
		isStringArray(o.reads) &&
		isStringArray(o.lists) &&
		isStringArray(o.writes) &&
		isStringArray(o.patterns) &&
		isStringArray(o.trees) &&
		isStringArray(o.walked) &&
		isStringArray(o.dbs) &&
		typeof o.whileSeen === "boolean" &&
		isStringArray(o.imports) &&
		isStringArray(o.closure)
	) {
		return {
			ok: true,
			reads: o.reads,
			lists: o.lists,
			writes: o.writes,
			patterns: o.patterns,
			trees: o.trees,
			walked: o.walked,
			dbs: o.dbs,
			whileSeen: o.whileSeen,
			imports: o.imports,
			closure: o.closure,
		};
	}
	return { ok: false, problem: PYTHON_PROBLEMS.badOutput() };
}

/** Names python would import from the run directory before the real module. */
function shadowProblem(runDir: string, names: ReadonlySet<string>): string | undefined {
	let entries;
	try {
		entries = readdirSync(runDir, { withFileTypes: true });
	} catch {
		return PYTHON_PROBLEMS.runDirUnreadable();
	}
	for (const entry of entries) {
		const n = entry.name;
		if (n === "__pycache__") continue;
		const dot = n.indexOf(".");
		const base = dot < 0 ? n : n.slice(0, dot);
		if (!names.has(base)) continue;
		const ext = dot < 0 ? "" : n.slice(dot);
		const isModuleFile = ext === ".py" || ext === ".pyc" || ext === ".pyw" || ext.endsWith(".so") || ext.endsWith(".pyd");
		if (isModuleFile || (dot < 0 && !entry.isFile())) return PYTHON_PROBLEMS.shadow(n);
	}
	return undefined;
}

/**
 * A python3 the hazard scan may parse with: the first on an absolute PATH entry outside the run directory
 * (never the project's own venv, which agents can write). The script is only parsed, so it need not be the
 * interpreter the command names.
 */
export function hazardInterpreter(pathEnv: string, runDir: string): string | undefined {
	const dir = resolve(runDir);
	for (const entry of pathEnv.split(":")) {
		if (!isAbsolute(entry)) continue;
		const file = join(entry, "python3");
		if (!isExecutable(file)) continue;
		const real = realOr(file);
		if (inside(file, dir) || inside(real, realOr(dir)) || isKeeperTempPath(file) || isKeeperTempPath(real)) continue;
		return file;
	}
	return undefined;
}

export function analyzePythonScript(script: string, options: AnalyzeOptions): PythonVerdict {
	for (const key of Object.keys(options.env)) {
		if (key.startsWith("PYTHON")) return { ok: false, problem: PYTHON_PROBLEMS.pythonEnv(key) };
	}
	const runDir = resolve(options.runDir);
	const moduleDir = resolve(options.moduleDir ?? options.runDir);
	const scratch = options.scratch ? resolve(options.scratch) : "";
	const pathEnv = options.env.PATH ?? "";
	const wanted = options.python ?? "python3";
	if (hasCodingCookieOrBom(script)) return { ok: false, problem: PYTHON_PROBLEMS.codingCookie() };
	const session = resolve(options.sessionDir ?? options.runDir);
	let resolved = resolveInterpreter(wanted, pathEnv, runDir);
	// a relative PATH entry is looked up where the script runs; an entry inside the session cwd is unsafe from anywhere
	if (session !== runDir && !("problem" in resolved)) {
		const here = resolveInterpreter(wanted, pathEnv, session);
		if ("problem" in here) resolved = here;
	}
	if ("problem" in resolved) return { ok: false, problem: resolved.problem };
	const interpreter = resolved.path;
	const realInterpreter = realOr(interpreter);
	const inTree = (dir: string) =>
		!!dir && (inside(interpreter, dir) || inside(realInterpreter, dir) || inside(realInterpreter, realOr(dir)));
	// Plain python3 through PATH keeps its old behaviour, shims included; every other name is stricter.
	const shim = wanted !== "python3" && [interpreter, realInterpreter].some((p) => p.split("/").includes("shims"));
	if (
		inTree(runDir) ||
		inTree(moduleDir) ||
		inTree(session) ||
		inTree(scratch) ||
		shim ||
		isKeeperTempPath(interpreter) ||
		isKeeperTempPath(realInterpreter)
	)
		return { ok: false, problem: PYTHON_PROBLEMS.unsafeInterpreter(interpreter) };
	const timeoutMs = options.timeoutMs ?? 2000;
	const version = interpreterVersion(interpreter, pathEnv, Math.max(timeoutMs, 2000));
	if (typeof version !== "string") return { ok: false, problem: version.problem };

	const allowWhile = options.allowWhile === true;
	const stdinData = options.stdinData === true;
	const sharedBases = options.shared === true ? [...new Set(["/tmp", tmpdir(), realOr("/tmp"), realOr(tmpdir())])].join("\n") : "";
	const argv = options.argv === undefined ? "" : JSON.stringify(options.argv);
	const key = [
		createHash("sha256").update(script).digest("hex"),
		realInterpreter,
		version,
		scratch,
		sharedBases,
		runDir,
		allowWhile ? "while" : "",
		stdinData ? "stdin" : "",
		argv,
	].join("\0");
	let raw = cache.get(key);
	if (!raw) {
		raw = runAnalyzer(script, interpreter, scratch, sharedBases, runDir, pathEnv, timeoutMs, allowWhile, stdinData, argv);
		if (cache.size >= CACHE_LIMIT) cache.clear();
		cache.set(key, raw);
	}
	if (!raw.ok) return { ok: false, problem: raw.problem };

	// The directory can change between calls, so the shadow check is never cached.
	const names = new Set<string>(
		options.allModules === true ? [...raw.closure, ...standardModules(interpreter, pathEnv, Math.max(timeoutMs, 2000))] : raw.closure,
	);
	if (options.allModules === true && names.size === raw.closure.length)
		return { ok: false, problem: PYTHON_PROBLEMS.notPython3("it could not list its modules") };
	const shadow = shadowProblem(moduleDir, names);
	if (shadow) return { ok: false, problem: shadow };
	const base = (name: string): string => name.split(".")[0] ?? name;
	const made = options.created?.find((name) => names.has(base(name)));
	if (made !== undefined) return { ok: false, problem: PYTHON_PROBLEMS.shadow(made) };
	// a module the script writes next to itself and then loads
	for (const path of raw.writes) {
		for (const [file, dir] of [
			[resolve(runDir, path), moduleDir],
			[realOr(dirname(resolve(runDir, path))) + sep + path.split("/").pop(), realOr(moduleDir)],
		] as const) {
			const rel = relative(dir, file);
			if (inside(file, dir) && names.has(base(rel.split(sep)[0] ?? ""))) return { ok: false, problem: PYTHON_PROBLEMS.writesModule(path) };
		}
	}
	// connecting to a missing database creates it. Never cached, like the shadow check.
	const missing = raw.dbs.find((path) => !isFile(resolve(runDir, path)));
	if (missing !== undefined) return { ok: false, problem: PYTHON_PROBLEMS.noDatabase(missing) };
	if (raw.whileSeen) return { ok: false, problem: PYTHON_PROBLEMS.whileNeedsGrant() };
	const effects: PythonEffects = { reads: [...raw.reads], lists: [...raw.lists], writes: [...raw.writes] };
	if (raw.patterns.length > 0) effects.patterns = [...raw.patterns];
	if (raw.trees.length > 0) effects.trees = [...raw.trees];
	if (raw.walked.length > 0) effects.walked = [...raw.walked];
	return { ok: true, effects, imports: [...raw.imports] };
}
