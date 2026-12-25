/** The hazard scan of python-hazard.ts, as python source run by `python3 -I -S -c`. */

export const SOURCE = String.raw`
import sys
import ast, json, re

UNKNOWN = '"$PK_UNRESOLVED"'
# the scan stopped before the end (UNREAD in python-hazard.ts)
UNREAD = 'rm -- "$PK_UNREAD"'
ARCHIVES = ("zipfile.ZipFile", "tarfile.open", "tarfile.TarFile", "tarfile.TarFile.open")

def quote(v):
    if v is None or "'" in v or any(ord(c) < 32 or ord(c) > 126 for c in v):
        return None
    return "'" + v + "'"

# a word of a command's argv: it may hold quotes and newlines, as in ["bash", "-c", script]
def argument(v):
    if any(c not in "\n\t" and (ord(c) < 32 or ord(c) > 126) for c in v):
        return UNKNOWN
    return "'" + v.replace("'", "'\\''") + "'"

# the quote a shell line is still inside at its end
def open_quote(text):
    state, k = "", 0
    while k < len(text):
        c = text[k]
        if c == "\\" and state != "'":
            k += 2
            continue
        if state == "" and c in "'\"":
            state = c
        elif c == state:
            state = ""
        k += 1
    return state

ARGV = json.loads(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else []
# calls that pass a value on as it is
PASSES = ("str", "bytes", "encode", "decode", "strip", "format", "dict")
# arguments a client sends with its request
SENT = ("headers", "auth", "token", "api_key", "auth_token", "access_token", "password")

class Scan:
    def __init__(self, tree):
        self.tree = tree
        self.lines = []
        self.overflow = False
        self.moves = []
        self.names = {}
        self.stars = []
        self.parents = {}
        self.archives = {}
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
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign) and self.opens_archive(node.value):
                self.archives.update((t.id, node.value) for t in node.targets if isinstance(t, ast.Name))
            elif isinstance(node, ast.withitem) and isinstance(node.optional_vars, ast.Name) and self.opens_archive(node.context_expr):
                self.archives[node.optional_vars.id] = node.context_expr

    def opens_archive(self, node):
        return isinstance(node, ast.Call) and self.dotted(node.func) in ARCHIVES

    # the call that opened the archive this node stands for, if it is one
    def archive_of(self, node):
        if self.opens_archive(node):
            return node
        return self.archives.get(node.id) if isinstance(node, ast.Name) else None

    # a literal member read from a zip archive, named under the archive so that a secret name asks
    def member(self, opened, node):
        name = None if node is None else self.literal(node)
        if name is None:
            return
        archive = self.literal(self.arg(opened, 0, "file")) if self.arg(opened, 0, "file") is not None else None
        path = quote(name if archive is None else archive + "/" + name.lstrip("/"))
        if path:
            self.emit("cat -- " + path)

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
        if line in self.lines:
            return
        if len(self.lines) >= 64:
            # too many effects to list: the caller asks rather than judging a part of them
            self.overflow = True
            return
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
        if isinstance(node, ast.Subscript) and self.dotted(node.value) == "sys.argv":
            at = node.slice.value if isinstance(node.slice, getattr(ast, "Index", ())) else node.slice
            if isinstance(at, ast.Constant) and type(at.value) is int and 0 <= at.value < len(ARGV):
                return ARGV[at.value]
            return None
        if isinstance(node, ast.Call):
            name = self.dotted(node.func)
            if name in ("os.path.expanduser", "str") and node.args:
                return self.literal(node.args[0], seen)
            # Path(a, b) joins like os.path.join: an absolute part starts over
            if name in ("os.path.join", "pathlib.Path", "pathlib.PurePath") and node.args:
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

    # a command string as known text and unknown parts (None): f-strings, "+", "%" and .format()
    def pieces(self, node, seen=()):
        value = self.literal(node)
        if value is not None:
            return [value]
        if isinstance(node, ast.Name) and node.id in self.values and node.id not in seen and len(seen) < 8:
            return self.pieces(self.values[node.id], seen + (node.id,))
        if isinstance(node, ast.JoinedStr):
            out = []
            for part in node.values:
                out += self.pieces(part.value if isinstance(part, ast.FormattedValue) else part, seen)
            return out
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            # walked without recursion: a long chain must not fail the whole scan
            out, stack = [], [node]
            while stack:
                at = stack.pop()
                if isinstance(at, ast.BinOp) and isinstance(at.op, ast.Add):
                    stack += [at.right, at.left]
                else:
                    out += self.pieces(at, seen)
            return out
        template, mark, bare, given = None, None, None, []
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod):
            template, mark, bare = node.left, r"(%%|%(?:\([^)]*\))?[#0 +-]*[\d.*]*[a-zA-Z])", "%s"
            given = node.right.elts if isinstance(node.right, ast.Tuple) else [node.right]
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "format":
            template, mark, bare = node.func.value, r"(\{\{|\}\}|\{[^{}]*\})", "{}"
            given = node.args
        text = None if template is None else self.literal(template)
        if text is None:
            return [None]
        # past a *starred argument the positions are unknown
        given = given[:next((k for k, a in enumerate(given) if isinstance(a, ast.Starred)), len(given))]
        out, taken = [], 0
        for k, chunk in enumerate(re.split(mark, text)):
            if k % 2 == 0:
                out.append(chunk)
            elif chunk in ("%%", "{{", "}}"):
                out.append(chunk[0])
            else:
                value = None
                if "*" in chunk or "%(" in chunk:
                    given = []
                # only a bare field is its argument as written; named and indexed ones take no position
                elif bare == "%s" or re.match(r"\{[!:}]", chunk):
                    if chunk == bare and taken < len(given):
                        value = self.literal(given[taken])
                    taken += 1
                out.append(value)
        return out

    # the pieces as one shell line; None when the program itself is unknown, which names no danger
    def shell_line(self, pieces):
        text = ""
        for piece in pieces:
            if piece is not None:
                text += piece
                continue
            if not re.match(r"\s*\S+\s", text):
                return None
            state = open_quote(text)
            text += "'" + UNKNOWN + "'" if state == "'" else "$PK_UNRESOLVED" if state == '"' else UNKNOWN
        return text or None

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

    # a literal argv of os.exec*, os.spawn* and pty.spawn is judged as that command
    def launch(self, name, node):
        if name == "pty.spawn":
            argv = self.arg(node, 0, "argv")
            if isinstance(argv, (ast.List, ast.Tuple)):
                return self.command(argv)
            program = None if argv is None else self.literal(argv)
            return self.run(None if program is None else argument(program))
        kind = name[len("os.exec"):] if name.startswith("os.exec") else name[len("os.spawn"):]
        args = node.args[1 if name.startswith("os.spawn") else 0:]
        if len(args) < 2:
            return
        if kind.startswith("l"):
            rest = args[2:-1] if kind.endswith("e") else args[2:]
        elif isinstance(args[1], (ast.List, ast.Tuple)):
            rest = args[1].elts[1:]
        else:
            return
        self.command(ast.List(elts=[args[0], *rest]))

    def command(self, node):
        if node is None:
            return self.run(None)
        if isinstance(node, (ast.List, ast.Tuple)):
            words = []
            for k, element in enumerate(node.elts):
                value = self.literal(element)
                if value is None and k == 0:
                    return self.run(None)
                words.append(UNKNOWN if value is None else argument(value))
            return self.run(" ".join(words) if words else None)
        self.run(self.shell_line(self.pieces(node)))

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
        elif name == "zipfile.ZipFile":
            mode = self.arg(node, 1, "mode")
            text = "r" if mode is None else self.literal(mode)
            if text == "r":
                self.read(self.arg(node, 0, "file"))
            elif text in ("w", "x", "a"):
                self.write(self.arg(node, 0, "file"))
        elif name in ("tarfile.open", "tarfile.TarFile", "tarfile.TarFile.open"):
            # "w:gz", "x|bz2", "a:": the first letter says whether the archive is written
            mode = self.arg(node, 1, "mode")
            text = None if mode is None else self.literal(mode)
            if text and text[0] in "wxa":
                self.write(self.arg(node, 0, "name"))
        elif name == "sqlite3.connect":
            database = None if first is None else self.literal(first)
            if database is not None:
                if database.startswith("file:"):
                    database = database[5:].split("?")[0]
                path = quote(database)
                if path:
                    self.emit("cat -- " + path)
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
            where = next((kw.value for kw in node.keywords if kw.arg == "cwd"), None)
            if where is None:
                self.command(first)
            else:
                # the command is judged in the directory it runs in
                before, self.lines = self.lines, []
                self.command(first)
                ran, self.lines = self.lines, before
                for line in ran:
                    self.emit("cd " + (self.path(where) or UNKNOWN) + " && " + line)
        elif name in ("os.chdir", "contextlib.chdir"):
            self.moves.append(self.path(first) or UNKNOWN)
        elif name == "os.fchdir":
            self.moves.append(UNKNOWN)
        elif name is not None and (name == "pty.spawn" or name.startswith("os.exec") or name.startswith("os.spawn")):
            self.launch(name, node)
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
                    self.overflow = self.overflow or inner.overflow
                    self.moves += inner.moves
                    for line in inner.lines:
                        self.emit(line)
                except (SyntaxError, ValueError, RecursionError):
                    self.run(None)
        elif name in ("__import__", "importlib.import_module"):
            self.run(None)
        elif name in ("getattr", "vars") and node.args and self.dotted(node.args[0]) in ("os", "shutil", "subprocess"):
            self.run(None)
        elif name == "os.getenv":
            self.variable(first, node)
        elif name == "os.environ.get" or name == "os.environ.pop":
            self.variable(first, node)
        elif isinstance(node.func, ast.Attribute):
            self.method(node, node.func)

    def method(self, node, func):
        attr = func.attr
        receiver = func.value
        known = self.literal(receiver)
        opened = self.archive_of(receiver)
        if attr in ("read", "open", "getinfo") and opened is not None and self.dotted(opened.func) == "zipfile.ZipFile":
            self.member(opened, self.arg(node, 0, "name"))
        elif attr in ("extract", "extractall") and opened is not None:
            target = self.arg(node, 1 if attr == "extract" else 0, "path")
            if target is None or (isinstance(target, ast.Constant) and target.value is None):
                self.emit("touch -- '.'")
            else:
                self.write(target)
        elif attr in ("unlink", "rmdir") and not node.args:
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

    # a value that only a request, a test or a comparison sees; anything unclear is not one
    def unprinted(self, node, depth=0):
        if depth > 4:
            return False
        at = node
        while True:
            up = self.parents.get(at)
            if isinstance(up, ast.keyword):
                if up.arg in SENT:
                    return self.dotted(getattr(self.parents.get(up), "func", None)) != "print"
                return False
            if isinstance(up, ast.Attribute) and isinstance(self.parents.get(up), ast.Call) and self.parents[up].func is up and up.attr in PASSES:
                at = self.parents[up]
                continue
            if isinstance(up, ast.Call) and at is not up.func:
                if isinstance(up.func, ast.Attribute) and up.func.attr in ("add_header", "putheader"):
                    return True
                if (self.dotted(up.func) or "") not in PASSES:
                    return False
            elif isinstance(up, ast.Assert):
                return at is up.test
            elif isinstance(up, (ast.If, ast.While, ast.IfExp)) and at is up.test:
                return True
            elif isinstance(up, ast.Compare) or (isinstance(up, ast.UnaryOp) and isinstance(up.op, ast.Not)):
                return True
            elif isinstance(up, ast.Assign) and at is up.value and len(up.targets) == 1:
                target = up.targets[0]
                if isinstance(target, ast.Subscript) and isinstance(target.value, ast.Attribute):
                    return target.value.attr == "headers"
                name = target if isinstance(target, ast.Name) else target.value if isinstance(target, ast.Subscript) else None
                if not isinstance(name, ast.Name):
                    return False
                uses = [n for n in ast.walk(self.tree) if isinstance(n, ast.Name) and n.id == name.id and isinstance(n.ctx, ast.Load) and n is not name]
                return len(uses) > 0 and all(self.stored(n) or self.unprinted(n, depth + 1) for n in uses)
            elif not isinstance(up, (ast.JoinedStr, ast.FormattedValue, ast.BinOp, ast.BoolOp, ast.Dict, ast.Tuple, ast.IfExp)):
                return False
            at = up

    # d["k"] = ... : the dict is only written to here
    def stored(self, node):
        up = self.parents.get(node)
        return isinstance(up, ast.Subscript) and up.value is node and isinstance(up.ctx, ast.Store)

    def variable(self, node, value):
        name = None if node is None else self.literal(node)
        if self.unprinted(value):
            return
        if name and name.replace("_", "a").isalnum() and not name[0].isdigit():
            self.emit('echo "$' + name + '"')

    def environment(self, node):
        # os.environ itself: one variable by name, or the whole thing when it is printed, written or walked
        parent = self.parents.get(node)
        if isinstance(parent, ast.Subscript) and parent.value is node:
            if isinstance(parent.ctx, ast.Load):
                self.variable(parent.slice if not isinstance(parent.slice, getattr(ast, "Index", ())) else parent.slice.value, parent)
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
    "os": ("remove", "unlink", "rmdir", "removedirs", "system", "popen", "rename", "replace", "mkdir", "makedirs", "getenv", "environ", "symlink", "link", "chmod", "chdir", "fchdir"),
    "shutil": ("rmtree", "move", "copy", "copy2", "copyfile", "copytree"),
    "subprocess": ("run", "call", "check_call", "check_output", "Popen", "getoutput", "getstatusoutput"),
}

try:
    scan = Scan(ast.parse(sys.stdin.buffer.read()))
    scan.visit()
    out = list(scan.lines)
    # the script moves: each effect is also judged from where it may have moved to
    for move in scan.moves[:4]:
        # an unknown one also hides where a relative cwd= lies
        out += ["cd " + move + " && " + line for line in scan.lines if move == UNKNOWN or not line.startswith("cd ")]
    if scan.overflow or len(scan.moves) > 4:
        out.append(UNREAD)
except (SyntaxError, ValueError, RecursionError, MemoryError):
    # python cannot run it either
    out = []
sys.stdout.write(json.dumps(out))
`;
