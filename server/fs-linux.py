"""Private Linux filesystem helper. stdin/stdout carry one bounded JSON message."""

import contextlib
import ctypes
import errno
import fnmatch
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import time


WIRE = 8 * 1024 * 1024
TEXT = 256 * 1024
FILE = 1024 * 1024
TOTAL = 8 * FILE
ENTRIES = 256
VISITS = 1024
DEPTH = 24
MOUNT_ANCHORS = {"/home", "/tmp", "/mnt", "/media", "/srv"}
SAFE_BASES = MOUNT_ANCHORS | {"/var/tmp"}
PROTECTED_NAMES = {
    ".git", ".gnupg", ".pki", ".aws", ".azure", ".kube", ".docker",
    ".netrc", ".git-credentials", ".gitconfig", "credentials.json", "authorized_keys",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "keyrings", "private-keys-v1.d",
    ".codex", ".agents", ".claude", ".opencode", ".yaz", ".bashrc", ".zshrc", ".profile",
    ".bash_profile", ".bash_login", ".zprofile", ".zlogin", ".zshenv", ".inputrc",
    ".mozilla", ".thunderbird", ".var", ".kde", ".password-store", ".vault-token",
    "firefox", "chromium", "google-chrome", "bravesoftware", "login data", "cookies",
    "cookies.sqlite", "logins.json", "key4.db", "web data", "local state", "profiles.ini",
    ".boto", ".oci", ".terraform.d", ".terraformrc", ".kubeconfig", ".s3cfg",
    ".gcloud", ".configstore", ".gem", ".cargo", ".rustup", ".npm", ".yarnrc",
    ".xauthority", ".xinitrc", ".pam_environment", ".ssh-agent", ".direnv", ".gitmodules",
}
SENSITIVE_NAMES = {
    ".env", ".npmrc", ".pypirc", ".envrc", ".config", ".local", ".cache", ".ssh",
    "credentials", "secrets", ".secrets", "token", ".token",
    ".bash_history", ".zsh_history",
}
KEY_SUFFIXES = (".key", ".pem", ".p12", ".pfx", ".kdbx", ".jks", ".keytab", ".gpg", ".age")
KEY_CONTENT = re.compile(
    rb"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|"
    rb"AGE-SECRET-KEY-1|PuTTY-User-Key-File-|openssh-key-v1\x00"
)
LIBC = ctypes.CDLL(None, use_errno=True)
RENAME = LIBC.renameat2
RENAME.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]


class Fault(Exception):
    pass


def require(condition, code="invalid"):
    if not condition:
        raise Fault(code)


def beneath(path, base):
    return path == base or path.startswith(base.rstrip("/") + "/")


def canonical(path, home=None, root=None):
    require(isinstance(path, str) and 0 < len(path) <= 2048)
    if home and (path == "~" or path.startswith("~/")):
        path = home + path[1:]
    elif root and not path.startswith("/"):
        path = root + "/" + path
    require(path.startswith("/") and not path.startswith("//"))
    require(all(ord(char) >= 32 and not 127 <= ord(char) <= 159 for char in path))
    parts = [part for part in path.split("/") if part and part != "."]
    require(".." not in parts and len(parts) <= 48)
    require(all(len(part.encode("utf-8")) <= 255 for part in parts))
    return "/" + "/".join(parts)


class Policy:
    def __init__(self, value, data_overrides):
        self.home = canonical(value["home"])
        self.root = canonical(value["root"])
        self.workspace_only = value.get("workspaceOnly", False)
        self.blocked = [
            canonical(value["state"]),
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            self.home + "/.local/bin", self.home + "/.local/share/flo", self.home + "/.local/share/yaz",
            self.home + "/.config/flo", self.home + "/.config/yaz",
        ]
        self.blocked.extend(canonical(path) for path in data_overrides)
        self.scopes = [(self.root, "full")]
        require(isinstance(value["scopes"], list) and len(value["scopes"]) <= 128)
        for scope in value["scopes"]:
            require(type(scope["enabled"]) is bool and scope["mode"] in {"full", "read", "ask", "deny"})
            if scope["enabled"]:
                self.scopes.append((canonical(scope["path"], self.home), scope["mode"]))

    def classify(self, path):
        require(not self.workspace_only or beneath(path, self.root), "denied")
        require(any(beneath(path, root) and path != root for root in SAFE_BASES), "denied")
        require(not any(beneath(path, root) for root in self.blocked), "denied")
        require(not beneath(path, self.home + "/.flo") or beneath(path, self.root), "denied")
        parts = path.lower().split("/")
        require(not any(part in PROTECTED_NAMES or part.endswith(KEY_SUFFIXES) or
                        part.startswith((".git~", "id_rsa.", "id_ed25519.", ".flo-tmp-"))
                        for part in parts), "denied")
        sensitive = [part in SENSITIVE_NAMES or part.startswith((".env.", "secrets.", "token.", "credentials."))
                     for part in parts]
        require(not any(sensitive[:-1]), "denied")
        return sensitive[-1]

    def access(self, path, write=False, metadata=False):
        sensitive = self.classify(path)
        require(not self.workspace_only or not sensitive, "denied")
        matches = [(root, mode) for root, mode in self.scopes if beneath(path, root)]
        modes = {mode for _, mode in matches}
        require(not self.workspace_only or "ask" not in modes, "denied")
        require(modes and "deny" not in modes and (not write or "read" not in modes), "denied")
        require(not sensitive or metadata, "sensitive")
        return sensitive, {root for root, mode in matches if mode == "ask"}, "read" in modes


def mount(fd):
    with open(f"/proc/self/fdinfo/{fd}", "rb") as info:
        for line in info:
            if line.startswith(b"mnt_id:"):
                return int(line.split()[1])
    raise Fault("unsafe")


def identity(info):
    return [str(info.st_dev), str(info.st_ino), info.st_mode]


def revision(info):
    return [*identity(info), info.st_nlink, str(info.st_size), str(info.st_mtime_ns), str(info.st_ctime_ns)]


@contextlib.contextmanager
def locate(path):
    """Resolve every component without links and pin the leaf and its parent."""
    with contextlib.ExitStack() as stack:
        def hold(name, parent=None):
            fd = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd

        fd = hold("/")
        mount_id = mount(fd)
        chain = [[*identity(os.fstat(fd)), mount_id]]
        parent = None
        parts = path.removeprefix("/").split("/") if path != "/" else []
        for index, part in enumerate(parts):
            parent = fd
            leaf = index == len(parts) - 1
            try:
                fd = hold(part, parent)
            except FileNotFoundError:
                require(leaf, "missing")
                yield parent, part, None, None, [chain, None]
                return
            info = os.fstat(fd)
            next_mount = mount(fd)
            prefix = "/" + "/".join(parts[:index + 1])
            require(next_mount == mount_id or prefix in MOUNT_ANCHORS, "unsafe")
            mount_id = next_mount
            directory = stat.S_ISDIR(info.st_mode)
            require(directory or (leaf and stat.S_ISREG(info.st_mode) and info.st_nlink == 1), "unsafe")
            require(os.readlink(f"/proc/self/fd/{fd}") == prefix, "conflict")
            chain.append([*identity(info), mount_id])
        yield parent, parts[-1] if parts else "", fd, os.fstat(fd), [chain, revision(os.fstat(fd))]


def probe(path):
    with locate(path) as node:
        return node[3], node[4]


def directory(info):
    return info is not None and stat.S_ISDIR(info.st_mode)


def check_node(node, expected, relaxed_directory=False):
    actual = node[4]
    if relaxed_directory and directory(node[3]):
        require(actual[0] == expected[0], "conflict")
    else:
        require(actual == expected, "conflict")


def fd_read(fd, flags=os.O_RDONLY):
    # This proc magic link is generated only from our own pinned descriptor.
    return os.open(f"/proc/self/fd/{fd}", flags)


def read_bytes(path, expected, limit=FILE):
    with locate(path) as node:
        check_node(node, expected)
        fd, info = node[2:4]
        require(info is not None and not directory(info), "invalid")
        require(info.st_size <= limit, "limit")
        with os.fdopen(fd_read(fd), "rb") as stream:
            data = stream.read(limit + 1)
            require(len(data) <= limit, "limit")
            require(revision(os.fstat(stream.fileno())) == expected[1], "conflict")
        require(probe(path)[1] == expected, "conflict")
    require(not KEY_CONTENT.search(data), "denied")
    return data


def names(path, expected, budget):
    with locate(path) as node:
        check_node(node, expected)
        require(directory(node[3]), "invalid")
        fd = fd_read(node[2], os.O_RDONLY | os.O_DIRECTORY)
        try:
            result = []
            with os.scandir(fd) as items:
                for item in items:
                    budget.visit()
                    result.append(item.name)
        finally:
            os.close(fd)
    require(probe(path)[1] == expected, "conflict")
    return sorted(result)


class Budget:
    def __init__(self):
        self.seen = 0
        self.bytes = 0

    def visit(self):
        self.seen += 1
        require(self.seen <= VISITS, "limit")

    def consume(self, size):
        self.bytes += size
        require(self.bytes <= TOTAL, "limit")


def walk(path, token, permit, *, recursive=True, skip=False, budget=None):
    budget = budget or Budget()
    result = {}

    def visit(parent, expected, depth):
        require(depth <= DEPTH, "limit")
        for name in names(parent, expected, budget):
            child = parent + "/" + name
            try:
                require(canonical(child) == child)
                permit(child)
                info, identity_token = probe(child)
                require(info is not None, "conflict")
            except Fault as problem:
                if skip and str(problem) in {"denied", "sensitive", "unsafe", "invalid"}:
                    continue
                raise
            result[child] = (info, identity_token)
            require(len(result) <= ENTRIES, "limit")
            if recursive and directory(info):
                visit(child, identity_token, depth + 1)

    visit(path, token, 1)
    return result


def encode(text, nonempty=False):
    require(isinstance(text, str) and (text or not nonempty))
    data = text.encode("utf-8")
    require(len(data) <= TEXT, "limit")
    require(not KEY_CONTENT.search(data), "denied")
    return data


def decode(data):
    require(b"\0" not in data, "text")
    try:
        return data.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        raise Fault("text") from None


def mode(info):
    return 0o600 | (info.st_mode & 0o177) if info is not None else 0o600


def rename(source, source_fd, destination, destination_fd, flags):
    if RENAME(source_fd, os.fsencode(source), destination_fd, os.fsencode(destination), flags):
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def replace_file(path, expected, data, permissions):
    require(not KEY_CONTENT.search(data), "denied")
    with locate(path) as node:
        check_node(node, expected)
        parent, name, _, info, _ = node
        require(info is None or not directory(info), "invalid")
        temporary = ".flo-tmp-" + secrets.token_hex(16)
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        created = identity(os.fstat(fd))
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fchmod(stream.fileno(), permissions)
                created = identity(os.fstat(stream.fileno()))
            with locate(path) as live:
                check_node(live, expected)
                require(identity(os.stat(temporary, dir_fd=parent, follow_symlinks=False)) == created, "conflict")
                if info is None:
                    rename(temporary, parent, name, parent, 1)
                else:
                    os.replace(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
        finally:
            with contextlib.suppress(FileNotFoundError):
                if identity(os.stat(temporary, dir_fd=parent, follow_symlinks=False)) == created:
                    os.unlink(temporary, dir_fd=parent)


def make_directory(path, expected):
    with locate(path) as node:
        check_node(node, expected)
        require(node[3] is None, "conflict")
        os.mkdir(node[1], 0o700, dir_fd=node[0])


def remove(path, expected, relaxed_directory=False):
    with locate(path) as node:
        check_node(node, expected, relaxed_directory)
        if directory(node[3]):
            os.rmdir(node[1], dir_fd=node[0])
        else:
            os.unlink(node[1], dir_fd=node[0])


def edit_text(path, token, args):
    old = decode(encode(args["oldText"], nonempty=True))
    new = decode(encode(args["newText"]))
    current = decode(read_bytes(path, token, TEXT))
    start = current.find(old)
    require(start >= 0 and current.find(old, start + 1) < 0, "match")
    return encode(current[:start] + new + current[start + len(old):])


def flags(args):
    for key in ("overwrite", "recursive", "literal", "includeHidden"):
        require(key not in args or type(args[key]) is bool)
    for key, minimum, maximum in (("offset", 0, TEXT), ("limit", 1, ENTRIES)):
        require(key not in args or type(args[key]) is int and minimum <= args[key] <= maximum)


def pattern(value):
    require(isinstance(value, str) and 0 < len(value) <= 256 and "\0" not in value)
    return value


def glob_match(path, expression):
    parts = expression.split("/")
    require(len(parts) <= DEPTH and all(part not in ("", ".", "..") for part in parts), "pattern")
    paths = path.split("/")
    matches = {0}
    for part in parts:
        if part == "**" and matches:
            matches = set(range(min(matches), len(paths) + 1))
        else:
            matches = {i + 1 for i in matches if i < len(paths) and fnmatch.fnmatchcase(paths[i], part)}
    return len(paths) in matches


def details(path, info):
    result = {"path": path, "type": "directory" if directory(info) else "file",
              "modifiedMs": info.st_mtime_ns // 1_000_000}
    if not directory(info):
        result["size"] = info.st_size
    return result


def page(results, args):
    offset = args.get("offset", 0)
    limit = args.get("limit", 100)
    return results[offset:offset + limit], len(results) > offset + limit


def grep(entries, prefix, args):
    query = pattern(args["pattern"])
    options = ["/usr/bin/rg", "--no-config", "--color=never", "--line-number", "--no-heading",
               "--no-filename", "--max-columns=512", "--max-count=256"]
    if args.get("literal"):
        options.append("--fixed-strings")
    options.extend(["--regexp", query, "-"])
    result = []
    budget = Budget()
    deadline = time.monotonic() + 7

    def match(data):
        remaining = deadline - time.monotonic()
        require(remaining > 0, "limit")
        try:
            output = subprocess.run(options, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    timeout=min(1, remaining), check=False, cwd="/")
        except FileNotFoundError:
            raise Fault("pattern") from None
        require(output.returncode in (0, 1), "pattern")
        return output.stdout

    match(b"")  # Validate the expression even if there are no searchable files.
    ceiling = min(1024, args.get("offset", 0) + args.get("limit", 100) + 1)
    require(args.get("offset", 0) < 1024, "limit")
    for path, (info, token) in entries.items():
        if directory(info) or info.st_size > TEXT:
            continue
        relative = path[len(prefix):].lstrip("/") if path != prefix else os.path.basename(path)
        if "filePattern" in args and not glob_match(relative, pattern(args["filePattern"])):
            continue
        try:
            data = read_bytes(path, token, TEXT)
            budget.consume(len(data))
            decode(data)
        except Fault as problem:
            if str(problem) in {"denied", "text"}:
                continue
            raise
        for line in match(data).decode("utf-8").split("\n"):
            number, divider, value = line.partition(":")
            if divider and number.isdecimal():
                result.append({"path": path, "line": int(number), "text": value})
            if len(result) >= ceiling:
                return result
    return result


def discovery(policy, name, path, info, token, args, ask):
    def permit(child):
        _, child_ask, _ = policy.access(child)
        require(child_ask <= ask, "denied")
        if name in {"grep", "glob"} or args.get("recursive"):
            require(os.path.basename(child) not in {"node_modules", "dist", "build", "target", "__pycache__", ".venv"}, "denied")
        require(args.get("includeHidden") or not os.path.basename(child).startswith("."), "denied")

    if directory(info):
        entries = walk(path, token, permit, recursive=name != "list_directory" or args.get("recursive", False),
                       skip=True)
    else:
        require(name == "grep")
        entries = {path: (info, token)}
    if name == "grep":
        items, more = page(grep(entries, path, args), args)
        return {"path": path, "matches": items, "truncated": more}
    expression = pattern(args["pattern"]) if "pattern" in args else None
    if expression is not None:
        glob_match("", expression)
    items, more = page([details(child, item[0]) for child, item in entries.items()
                        if expression is None or glob_match(child[len(path) + 1:], expression)], args)
    return {"path": path, "entries" if name == "list_directory" else "matches": items, "truncated": more}


def scope_confines(policy, path):
    require(not any(beneath(block, path) for block in [policy.root, *policy.blocked]), "denied")


class Plan:
    def __init__(self, policy, name, args):
        self.policy = policy
        self.args = args
        self.name = name
        self.nodes = {}
        self.paths = []
        self.ask = set()
        self.sensitive = False
        self.actions = []
        self.destination = None
        flags(args)
        if name == "apply_patch":
            changes = args["changes"]
            require(isinstance(changes, list) and 1 <= len(changes) <= 16)
            action_names = {"create": "write_file", "replace": "write_file",
                            "edit": "edit_file", "delete": "delete_file"}
            for change in changes:
                require(isinstance(change, dict) and change["action"] in action_names)
                self.add(action_names[change["action"]], change, patch=True)
        else:
            self.add(name, args)
        encoded = json.dumps({path: node[1] for path, node in self.nodes.items()}, sort_keys=True)
        self.token = hashlib.sha256(encoded.encode()).hexdigest()

    def permit(self, path, write=False, metadata=False):
        sensitive, ask, _ = self.policy.access(path, write=write, metadata=metadata)
        self.sensitive |= sensitive
        self.ask.update(ask)

    def record(self, path, must_exist=True):
        require(path not in self.nodes, "invalid")
        info, token = probe(path)
        require(not must_exist or info is not None, "missing")
        self.nodes[path] = info, token
        self.paths.append(path)
        return info, token

    def add(self, name, args, patch=False):
        transfer = name in {"copy_file", "move_file"}
        direct_write = name in {"write_file", "edit_file", "create_directory", "delete_file", "move_file"}
        require(direct_write or transfer or name in {"read_file", "file_info", "list_directory", "glob", "grep"})
        path = canonical(args["source" if transfer else "path"], self.policy.home, self.policy.root)
        if direct_write:
            require(not beneath(self.policy.root, path), "denied")
        self.permit(path, direct_write, metadata=name == "file_info")
        new = name in {"write_file", "create_directory"} and args.get("action") != "replace"
        info, token = self.record(path, not new)
        if name in {"read_file", "write_file", "edit_file"} or patch:
            require(not directory(info))
        if name == "write_file":
            require((args.get("action") != "create" and args.get("overwrite", True)) or info is None, "conflict")
            encode(args["content"])
        if name == "edit_file":
            encode(args["oldText"], nonempty=True)
            encode(args["newText"])
        if name == "create_directory":
            require(info is None, "conflict")
        if name in {"list_directory", "glob"}:
            require(directory(info))
        if name in {"glob", "grep"} or "pattern" in args:
            pattern(args["pattern"])
        if "filePattern" in args:
            glob_match("", pattern(args["filePattern"]))
        tree = {path: (info, token)}
        if directory(info) and (direct_write or transfer):
            scope_confines(self.policy, path)
            if name == "delete_file" and not args.get("recursive"):
                require(not names(path, token, Budget()), "invalid")
            else:
                descendants = walk(path, token, lambda child: self.permit(child, direct_write))
                tree.update(descendants)
                self.nodes.update(descendants)
                self.paths.extend(descendants)
        self.actions.append((name, path, args, tree))
        if transfer:
            destination = canonical(args["destination"], self.policy.home, self.policy.root)
            require(not beneath(destination, path) and not beneath(path, destination))
            self.permit(destination, write=True)
            target, destination_token = self.record(destination, must_exist=False)
            require(target is None, "conflict")
            if directory(info):
                scope_confines(self.policy, destination)
                for child in list(tree)[1:]:
                    mapped = destination + child[len(path):]
                    self.permit(mapped, write=True)
                    self.paths.append(mapped)
            self.destination = destination, destination_token

    def output(self):
        return {"paths": self.paths, "ask": bool(self.ask) or self.sensitive,
                "sensitive": self.sensitive, "token": self.token}

    def execute(self):
        if self.name == "apply_patch":
            operations = [self.prepare(name, path, args, tree) for name, path, args, tree in self.actions]
            return {"changes": [operation() for operation in operations]}
        name, path, args, tree = self.actions[0]
        return self.prepare(name, path, args, tree)()

    def prepare(self, name, path, args, tree):
        info, token = tree[path]
        if name == "file_info":
            return lambda: details(path, current(path, token))
        if name == "read_file":
            content = decode(read_bytes(path, token, TEXT))
            lines = content.splitlines(keepends=True)
            selected, more = page(lines, args)
            return lambda: {"path": path, "content": "".join(selected), "startLine": args.get("offset", 0) + 1,
                            "totalLines": len(lines), "truncated": more}
        if name in {"list_directory", "glob", "grep"}:
            return lambda: discovery(self.policy, name, path, info, token, args, self.ask)
        if name in {"write_file", "edit_file"}:
            if name == "write_file":
                data = encode(args["content"])
                if info is not None:
                    read_bytes(path, token)  # Refuse to replace recognizable private-key material.
            else:
                data = edit_text(path, token, args)
            return lambda: write_output(path, token, data, mode(info))
        if name == "create_directory":
            def create():
                make_directory(path, token)
                return {"path": path, "created": True}
            return create
        # Check all bytes and identities before a recursive mutation. This also bars
        # commonly recognizable private-key material with an unfamiliar filename.
        data = file_data(tree)
        if name == "delete_file":
            def delete():
                check_tree(tree)
                for child, (entry, identity_token) in reversed(list(tree.items())):
                    remove(child, identity_token, relaxed_directory=directory(entry))
                return {"path": path, "deleted": True}
            return delete
        destination, target_token = self.destination
        if name == "move_file":
            def move():
                check_tree(tree)
                with locate(path) as source, locate(destination) as target:
                    check_node(source, token)
                    check_node(target, target_token)
                    rename(source[1], source[0], target[1], target[0], 1)
                return {"source": path, "destination": destination}
            return move

        def copy():
            check_tree(tree)
            if not directory(info):
                replace_file(destination, target_token, data[path], mode(info))
            else:
                copy_directory(path, destination, target_token, tree, data)
            return {"source": path, "destination": destination}
        return copy


def current(path, expected):
    with locate(path) as node:
        check_node(node, expected)
        return node[3]


def write_output(path, token, data, permissions):
    replace_file(path, token, data, permissions)
    return {"path": path, "bytesWritten": len(data)}


def file_data(tree, skip=False):
    budget = Budget()
    data = {}
    for child, (info, token) in tree.items():
        if not directory(info):
            try:
                content = read_bytes(child, token)
            except Fault as problem:
                if skip and str(problem) == "denied":
                    continue
                raise
            budget.consume(len(content))
            data[child] = content
    return data


def check_tree(tree):
    for path, (_, token) in tree.items():
        current(path, token)


def new_child(path, parent_token):
    info, token = probe(path)
    require(info is None and token[0] == parent_token[0], "conflict")
    return token


def populate_tree(source, destination, pinned, tree, data, created):
    for original, (info, _) in tree.items():
        target = destination + original[len(source):]
        parent_token = pinned[os.path.dirname(target)]
        token = new_child(target, parent_token)
        if directory(info):
            make_directory(target, token)
            info_after, pinned[target] = probe(target)
            require(directory(info_after) and pinned[target][0][:-1] == parent_token[0], "conflict")
            created[target] = True, pinned[target]
        elif original in data:
            replace_file(target, token, data[original], mode(info))
            created[target] = False, probe(target)[1]


def copy_directory(source, destination, target_token, tree, data):
    temporary = os.path.dirname(destination) + "/.flo-tmp-" + secrets.token_hex(16)
    parent_token = [target_token[0], None]
    created = {}
    try:
        populate_tree(source, temporary, {os.path.dirname(temporary): parent_token}, tree, data, created)
        check_tree(tree)
        with locate(temporary) as staging, locate(destination) as target:
            check_node(staging, created[temporary][1], relaxed_directory=True)
            check_node(target, target_token)
            rename(staging[1], staging[0], target[1], target[0], 1)
    finally:
        for path, (is_directory, token) in reversed(list(created.items())):
            with contextlib.suppress(Fault, OSError):
                remove(path, token, relaxed_directory=is_directory)


class Snapshot:
    def __init__(self, policy, request):
        self.policy = policy
        self.source = canonical(request["source"], policy.home, policy.root)
        self.stage = canonical(request["stage"])
        require(not beneath(self.stage, self.source) and not beneath(self.source, self.stage), "stage")
        require(not beneath(self.stage, policy.blocked[1]), "stage")
        require(any(beneath(self.stage, base) and self.stage != base for base in SAFE_BASES), "stage")
        grants = request["extra"]
        require(isinstance(grants, list) and len(grants) <= 32)
        self.extra = {canonical(grant, policy.home, policy.root) for grant in grants}
        self.read_only = self.access(self.source)
        source_info, self.source_token = probe(self.source)
        stage_info, self.stage_token = probe(self.stage)
        require(directory(source_info) and directory(stage_info), "stage")
        require(stage_info.st_uid == os.geteuid() and stage_info.st_mode & 0o077 == 0, "stage")

    def access(self, path, write=False):
        _, ask, read_only = self.policy.access(path, write=write)
        for scope in ask:
            require(any(beneath(path, grant) and beneath(grant, scope) for grant in self.extra), "denied")
        return read_only

    def permit(self, path):
        read_only = self.access(path)
        require(read_only == self.read_only, "mixed")

    def existing(self):
        tree = walk(self.source, self.source_token, self.permit, skip=True)
        data = file_data(tree, skip=True)
        tree = {path: entry for path, entry in tree.items() if directory(entry[0]) or path in data}
        return tree, data

    def manifest(self, tree, data):
        entries = {}
        for path, (info, token) in tree.items():
            entries[path] = [token, hashlib.sha256(data[path]).hexdigest() if path in data else None, mode(info)]
        return {"source": self.source_token, "stage": self.stage_token[0],
                "readOnly": self.read_only, "entries": entries}

    def create(self):
        require(not names(self.stage, self.stage_token, Budget()), "stage")
        tree, data = self.existing()
        check_tree(tree)
        populate_tree(self.source, self.stage, {self.stage: self.stage_token}, tree, data, {})
        return self.manifest(tree, data)

    def commit(self, manifest):
        tree, data = self.existing()
        require(self.manifest(tree, data) == manifest, "conflict")

        def allow_stage(path):
            self.permit(self.source + path[len(self.stage):])

        staged = walk(self.stage, self.stage_token, allow_stage)
        staged_data = file_data(staged)
        proposed = {self.source + path[len(self.stage):]: values for path, values in staged.items()}
        stage_lookup = {self.source + path[len(self.stage):]: path for path in staged}
        removals = []
        writes = []
        for path, (info, token) in tree.items():
            if path not in proposed:
                self.access(path, write=True)
                if directory(info):
                    require(all(path + "/" + name in tree for name in names(path, token, Budget())), "stage")
                removals.append((path, info, token))
        for path, (info, _) in proposed.items():
            old_info, token = tree.get(path, (None, None))
            if old_info is not None:
                require(directory(info) == directory(old_info), "stage")
            if directory(info):
                if old_info is None:
                    self.access(path, write=True)
                    writes.append((path, None, None, None))
                continue
            new_data = staged_data[stage_lookup[path]]
            if new_data != data.get(path) or mode(info) != mode(old_info):
                self.access(path, write=True)
                writes.append((path, token, new_data, mode(info)))
        check_tree(staged)
        current(self.stage, self.stage_token)
        check_tree(tree)
        current(self.source, self.source_token)
        pinned = {self.source: self.source_token}
        pinned.update({path: token for path, (info, token) in tree.items() if directory(info)})
        # Preflight all new names whose parents already exist. Hidden exclusions
        # must never be overwritten or discovered through a staged replacement.
        for path, token, _, _ in writes:
            parent = os.path.dirname(path)
            if token is None and parent in pinned:
                new_child(path, pinned[parent])
        for path, info, token in reversed(removals):
            remove(path, token, relaxed_directory=directory(info))
        for path, token, content, permissions in writes:
            if token is None:
                parent_token = pinned[os.path.dirname(path)]
                token = new_child(path, parent_token)
            if content is None:
                make_directory(path, token)
                info, pinned[path] = probe(path)
                require(directory(info) and pinned[path][0][:-1] == token[0], "conflict")
            else:
                replace_file(path, token, content, permissions)


def dispatch(request):
    policy = Policy(request["policy"], request.get("dataOverrides", []))
    op = request["op"]
    if op == "scope":
        path = canonical(request["path"], policy.home, policy.root)
        policy.classify(path)
        info, _ = probe(path)
        require(info is not None, "missing")
        return path
    if op in {"snapshot", "commit"}:
        snapshot = Snapshot(policy, request)
        return snapshot.create() if op == "snapshot" else snapshot.commit(request["manifest"])
    require(op in {"plan", "execute"})
    try:
        plan = Plan(policy, request["name"], request["args"])
    except Fault as problem:
        if op == "execute" and str(problem) in {"missing", "unsafe", "invalid"}:
            raise Fault("conflict") from None
        raise
    if op == "plan":
        return plan.output()
    require(plan.token == request["token"], "conflict")
    return plan.execute()


def main():
    try:
        data = sys.stdin.buffer.read(WIRE + 1)
        require(len(data) <= WIRE, "limit")
        result = dispatch(json.loads(data))
        response = {"ok": True, "result": result}
    except Fault as problem:
        response = {"ok": False, "error": str(problem)}
    except subprocess.TimeoutExpired:
        response = {"ok": False, "error": "limit"}
    except (TypeError, ValueError, KeyError, AttributeError, UnicodeError):
        response = {"ok": False, "error": "invalid"}
    except OSError as problem:
        code = {
            errno.EEXIST: "conflict", errno.ENOTEMPTY: "conflict", errno.ENOENT: "missing",
            errno.EACCES: "denied", errno.EPERM: "denied", errno.ELOOP: "unsafe", errno.EXDEV: "unsafe",
        }.get(problem.errno, "failed")
        response = {"ok": False, "error": code}
    sys.stdout.write(json.dumps(response, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
