/**
 * Hazard scan of inline python (ADR: python is judged by what it visibly does). The strict analyzer
 * (python.ts) decides what may be *allowed*; this one reads any script, including those it refuses, and
 * says what the script visibly does as shell lines: `rm -r -- 'p'`, `touch -- 'p'`, `cat -- 'p'`, the
 * text of `os.system` or `subprocess`, `env`. Only the hazard checks read those lines, so it can add an
 * ask and never an allow.
 *
 * The script is parsed with python's own `ast` in `python3 -I -S` from an empty directory; it is never
 * run or imported. A delete or a command that can't be resolved becomes one on `"$PK_UNRESOLVED"`, which
 * the shell checks ask about; an unresolved write path is left out, as auto does for `tee $OUT`.
 *
 * Not seen: obfuscated code, and writes made inside libraries (`tarfile.extractall`, `df.to_csv`).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SOURCE = String.raw`
import sys
import ast, json

UNKNOWN = '"$PK_UNRESOLVED"'

def quote(v):
    if v is None or "'" in v or any(ord(c) < 32 or ord(c) > 126 for c in v):
        return None
    return "'" + v + "'"

class Scan:
    def __init__(self, tree):
        self.tree = tree
        self.lines = []
        self.names = {}
        self.stars = []
        self.parents = {}
        for node in ast.walk(tree):
            for child in ast.iter_child_nodes(node):
                self.parents[child] = node
            if isinstance(node, ast.Import):
                for a in node.names:
                    self.names[a.asname or a.name.split(".")[0]] = a.name if a.asname else a.name.split(".")[0]
                    if a.name.split(".")[0] == "ctypes":
                        self.run(None)
            elif isinstance(node, ast.ImportFrom) and node.module:
                if node.module.split(".")[0] == "ctypes":
                    self.run(None)
                for a in node.names:
                    if a.name == "*":
                        self.stars.append(node.module)
                    else:
                        self.names[a.asname or a.name] = node.module + "." + a.name
        self.bind()

    def bind(self):
        # names with exactly one binding: a plain constant, or the items of a literal glob or listing
        stores = {}
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
                stores[node.id] = stores.get(node.id, 0) + 1
            elif isinstance(node, ast.arg):
                stores[node.arg] = stores.get(node.arg, 0) + 2
        self.values, self.listed = {}, {}
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                name = node.targets[0].id
                if stores.get(name) == 1:
                    self.values[name] = node.value
            elif isinstance(node, (ast.For, ast.comprehension)) and isinstance(node.target, ast.Name):
                root = self.listing(node.iter)
                if root is not None and stores.get(node.target.id) == 1:
                    self.listed[node.target.id] = root.rstrip("/") + "/_match" if root != "." else "_match"

    def listing(self, node):
        # the directory the items of glob.glob / Path.glob / iterdir lie under
        if isinstance(node, ast.Call):
            name = self.dotted(node.func)
            if name in ("sorted", "list", "reversed") and node.args:
                return self.listing(node.args[0])
            if name in ("glob.glob", "glob.iglob") and node.args:
                return self.above(self.literal(node.args[0]))
            if isinstance(node.func, ast.Attribute) and node.func.attr in ("glob", "rglob", "iterdir"):
                base = self.literal(node.func.value)
                if base is None:
                    return None
                if node.func.attr == "iterdir":
                    return base
                tail = self.above(self.literal(node.args[0]) if node.args else None)
                return None if tail is None else base if tail == "." else base.rstrip("/") + "/" + tail
        return None

    def above(self, pattern):
        if pattern is None or ".." in pattern.split("/"):
            return None
        parts = []
        for part in pattern.split("/")[:-1]:
            if any(c in part for c in "*?["):
                break
            parts.append(part)
        return "/".join(parts) or ("/" if pattern.startswith("/") else ".")

    def emit(self, line):
        if line not in self.lines and len(self.lines) < 64:
            self.lines.append(line)

    def dotted(self, node):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "__import__" and node.args:
            first = node.args[0]
            return first.value if isinstance(first, ast.Constant) and isinstance(first.value, str) else None
        if isinstance(node, ast.Name):
            if node.id in self.names:
                return self.names[node.id]
            for module in self.stars:
                if module in ("os", "shutil", "subprocess") and node.id in STARRED[module]:
                    return module + "." + node.id
            return node.id
        if isinstance(node, ast.Attribute):
            base = self.dotted(node.value)
            return None if base is None else base + "." + node.attr
        return None

    def literal(self, node, seen=()):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return node.value
        if isinstance(node, ast.Name) and node.id not in seen:
            if node.id in self.listed:
                return self.listed[node.id]
            if node.id in self.values and len(seen) < 8:
                return self.literal(self.values[node.id], seen + (node.id,))
        if isinstance(node, ast.Call):
            name = self.dotted(node.func)
            if name in ("os.path.expanduser", "pathlib.Path", "pathlib.PurePath", "str") and node.args:
                parts = [self.literal(a, seen) for a in node.args]
                return None if any(p is None for p in parts) else "/".join(parts)
            if name == "os.path.join" and node.args:
                parts = [self.literal(a, seen) for a in node.args]
                if any(p is None for p in parts):
                    return None
                out = parts[0]
                for p in parts[1:]:
                    out = p if p.startswith("/") else out.rstrip("/") + "/" + p
                return out
            if name == "pathlib.Path.home" and not node.args:
                return "~"
            if isinstance(node.func, ast.Attribute) and node.func.attr in ("expanduser", "resolve", "absolute") and not node.args:
                return self.literal(node.func.value, seen)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            left, right = self.literal(node.left, seen), self.literal(node.right, seen)
            if left is not None and right is not None:
                return right if right.startswith("/") else left.rstrip("/") + "/" + right
        return None

    def arg(self, node, k, *keywords):
        if len(node.args) > k:
            return node.args[k]
        for kw in node.keywords:
            if kw.arg in keywords:
                return kw.value
        return None

    def path(self, node):
        return None if node is None else quote(self.literal(node))

    def read(self, node):
        p = self.path(node)
        if p:
            self.emit("cat -- " + p)

    def write(self, node):
        p = self.path(node)
        if p:
            self.emit("touch -- " + p)

    def delete(self, node, recursive=False):
        self.emit(("rm -r -- " if recursive else "rm -- ") + (self.path(node) or UNKNOWN))

    def run(self, line):
        if line is not None:
            self.emit(line)

    def command(self, node):
        if node is None:
            return self.run(None)
        if isinstance(node, (ast.List, ast.Tuple)):
            words = []
            for k, element in enumerate(node.elts):
                value = self.literal(element)
                if value is None and k == 0:
                    return self.run(None)
                words.append(UNKNOWN if value is None else (quote(value) or UNKNOWN))
            return self.run(" ".join(words) if words else None)
        value = self.literal(node)
        self.run(value if value is not None and "\n" not in value else None)

    def call(self, node):
        name = self.dotted(node.func)
        first = self.arg(node, 0, "path", "file", "src", "args", "command", "cmd")
        if name in ("open", "io.open", "codecs.open"):
            mode = self.arg(node, 1, "mode")
            text = self.literal(mode) if mode is not None else "r"
            if text is None or any(c in text for c in "wax+"):
                self.write(first)
            if text is None or "r" in text or "+" in text:
                self.read(first)
        elif name in ("os.remove", "os.unlink", "os.rmdir", "os.removedirs", "os.truncate"):
            self.delete(first)
        elif name == "shutil.rmtree":
            self.delete(first, True)
        elif name in ("os.rename", "os.replace", "os.renames", "shutil.move"):
            source, target = self.path(first), self.path(self.arg(node, 1, "dst"))
            self.emit("mv -- " + (source or UNKNOWN) + " " + (target or UNKNOWN))
        elif name in ("shutil.copy", "shutil.copy2", "shutil.copyfile", "shutil.copytree"):
            self.read(first)
            self.write(self.arg(node, 1, "dst"))
        elif name in ("os.mkdir", "os.makedirs", "os.chmod", "os.chown", "os.utime", "os.mkfifo"):
            self.write(first)
        elif name in ("os.symlink", "os.link"):
            source, target = self.path(first), self.path(self.arg(node, 1, "dst"))
            if source and target:
                self.emit("ln -s -- " + source + " " + target)
        elif name in ("os.system", "os.popen", "subprocess.getoutput", "subprocess.getstatusoutput"):
            self.command(first)
        elif name in ("subprocess.run", "subprocess.call", "subprocess.check_call", "subprocess.check_output", "subprocess.Popen"):
            self.command(first)
        elif name is not None and (name.startswith("os.exec") or name.startswith("os.spawn") or name.startswith("os.posix_spawn") or name in ("pty.spawn", "asyncio.create_subprocess_exec", "asyncio.create_subprocess_shell")):
            self.run(None)
        elif name in ("eval", "exec", "compile", "builtins.eval", "builtins.exec"):
            code = self.literal(first) if first is not None else None
            if code is None:
                self.run(None)
            else:
                try:
                    inner = Scan(ast.parse(code))
                    inner.visit()
                    for line in inner.lines:
                        self.emit(line)
                except (SyntaxError, ValueError, RecursionError):
                    self.run(None)
        elif name in ("__import__", "importlib.import_module"):
            self.run(None)
        elif name in ("getattr", "vars") and node.args and self.dotted(node.args[0]) in ("os", "shutil", "subprocess"):
            self.run(None)
        elif name == "os.getenv":
            self.variable(first)
        elif name == "os.environ.get" or name == "os.environ.pop":
            self.variable(first)
        elif isinstance(node.func, ast.Attribute):
            self.method(node, node.func)

    def method(self, node, func):
        attr = func.attr
        receiver = func.value
        known = self.literal(receiver)
        if attr in ("unlink", "rmdir") and not node.args:
            self.delete(receiver)
        elif attr == "rmtree":
            self.delete(self.arg(node, 0, "path"), True)
        elif attr in ("write_text", "write_bytes", "touch", "mkdir") and known is not None:
            self.write(receiver)
        elif attr in ("read_text", "read_bytes") and known is not None:
            self.read(receiver)
        elif attr == "open" and known is not None:
            mode = self.arg(node, 0, "mode")
            text = self.literal(mode) if mode is not None else "r"
            if text is None or any(c in text for c in "wax+"):
                self.write(receiver)
            else:
                self.read(receiver)
        elif attr in ("rename", "replace") and known is not None and len(node.args) == 1:
            self.emit("mv -- " + (quote(known) or UNKNOWN) + " " + (self.path(node.args[0]) or UNKNOWN))

    def variable(self, node):
        name = None if node is None else self.literal(node)
        if name and name.replace("_", "a").isalnum() and not name[0].isdigit():
            self.emit('echo "$' + name + '"')

    def environment(self, node):
        # os.environ itself: one variable by name, or the whole thing when it is printed, written or walked
        parent = self.parents.get(node)
        if isinstance(parent, ast.Subscript) and parent.value is node:
            if isinstance(parent.ctx, ast.Load):
                self.variable(parent.slice if not isinstance(parent.slice, getattr(ast, "Index", ())) else parent.slice.value)
            return
        if isinstance(parent, ast.Attribute):
            if parent.attr not in ("items", "values", "copy"):
                return
            node = self.parents.get(parent, parent)
        at = node
        while at is not None:
            up = self.parents.get(at)
            if isinstance(up, ast.Call) and at is not up.func:
                name = self.dotted(up.func) or ""
                if name in ("print", "str", "repr", "json.dumps", "json.dump", "sys.stdout.write", "pprint.pprint", "pprint.pformat", "sorted", "list") or name.endswith(".write"):
                    return self.emit("env")
            if isinstance(up, (ast.For, ast.comprehension)) and up.iter is at:
                if isinstance(at, ast.Call) and isinstance(at.func, ast.Attribute) and at.func.attr in ("items", "values"):
                    return self.emit("env")
                return
            if isinstance(up, (ast.FormattedValue, ast.Expr)):
                return self.emit("env")
            if isinstance(up, ast.stmt):
                return
            at = up

    def visit(self):
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call):
                self.call(node)
            elif isinstance(node, (ast.Attribute, ast.Name)) and self.dotted(node) == "os.environ":
                self.environment(node)

STARRED = {
    "os": ("remove", "unlink", "rmdir", "removedirs", "system", "popen", "rename", "replace", "mkdir", "makedirs", "getenv", "environ", "symlink", "link", "chmod"),
    "shutil": ("rmtree", "move", "copy", "copy2", "copyfile", "copytree"),
    "subprocess": ("run", "call", "check_call", "check_output", "Popen", "getoutput", "getstatusoutput"),
}

try:
    scan = Scan(ast.parse(sys.stdin.buffer.read()))
    scan.visit()
    out = scan.lines
except (SyntaxError, ValueError, RecursionError, MemoryError):
    # python cannot run it either
    out = []
sys.stdout.write(json.dumps(out))
`;

const cache = new Map<string, readonly string[]>();
const CACHE_LIMIT = 256;
const TIMEOUT_MS = 2000;

/**
 * The shell lines a script visibly amounts to, parsed by `interpreter` (already vetted by the caller).
 * A scan that fails to run reports one unresolved command, so it asks rather than passing.
 */
export function pythonHazards(script: string, interpreter: string, pathEnv: string): readonly string[] {
	const key = `${interpreter}\0${createHash("sha256").update(script).digest("hex")}`;
	const hit = cache.get(key);
	if (hit !== undefined) return hit;
	const lines = scan(script, interpreter, pathEnv);
	if (cache.size >= CACHE_LIMIT) cache.clear();
	cache.set(key, lines);
	return lines;
}

function scan(script: string, interpreter: string, pathEnv: string): readonly string[] {
	// the script could not be looked at at all: ask, as for a delete whose target is unknown
	const failed = ['rm -- "$PK_UNRESOLVED"'];
	let neutral: string;
	try {
		neutral = mkdtempSync(join(tmpdir(), "pi-keeper-pyan-"));
	} catch {
		return failed;
	}
	try {
		const result = spawnSync(interpreter, ["-I", "-S", "-c", SOURCE], { input: script, timeout: TIMEOUT_MS, env: { PATH: pathEnv, LC_ALL: "C" }, cwd: neutral, stdio: ["pipe", "pipe", "pipe"], encoding: "utf8", maxBuffer: 1024 * 1024 });
		if (result.error !== undefined || result.status !== 0) return failed;
		const parsed: unknown = JSON.parse(result.stdout);
		return Array.isArray(parsed) && parsed.every((line) => typeof line === "string") ? parsed : failed;
	} catch {
		return failed;
	} finally {
		try {
			rmSync(neutral, { recursive: true, force: true });
		} catch {
			// best effort
		}
	}
}
