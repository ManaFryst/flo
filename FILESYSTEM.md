# Native filesystem

Flo's Linux filesystem tools use the workspace as an implicit `full` scope.
Relative paths, including `.`, resolve from the workspace; absolute paths and
`~/` are also accepted. A `..` component is rejected. Access elsewhere requires
an enabled scope. Overlapping scopes combine restrictively: `deny` blocks
access, `read` blocks changes, and `ask` requires approval even when overlapping
another grant. Disabled scopes do not contribute permissions.

These built-ins cannot access Flo's private application state, including
`<private-data-directory>/skills`, even if a broad scope is configured. Skill
loading is a separate application capability and does not broaden filesystem
access. See [Skills](SKILLS.md).

| Tool | Arguments |
| --- | --- |
| `read_file` | `path`, optional `offset`, `limit`. UTF-8; offset is zero-based and the returned `startLine` is one-based. |
| `write_file` | `path`, `content`, optional `overwrite` (default `true`). |
| `edit_file` | `path`, `oldText`, `newText`. The old text must occur exactly once. |
| `apply_patch` | `changes`: up to 16 distinct paths with `action` of `create`, `replace`, `edit`, or `delete`. Create and replace take `content`; edit takes `oldText` and `newText`. |
| `list_directory` | `path`, optional `recursive`, `includeHidden`, `pattern`, `offset`, `limit`. |
| `glob` | `path`, `pattern`, optional `includeHidden`, `offset`, `limit`. |
| `grep` | `path`, `pattern`, optional `literal`, `filePattern`, `includeHidden`, `offset`, `limit`. |
| `file_info` | `path`. Returns type, size for files, and modification time. |
| `create_directory` | `path`; parent must exist. |
| `move_file`, `copy_file` | `source`, `destination`; directory trees are supported, and the destination must be absent. |
| `delete_file` | `path`, optional `recursive`; nonempty directories require it. |

Discovery filters use slash-separated relative globs. `*` matches within one
component and `**` can match any number of components. Explicitly addressed
ordinary hidden files are available; directory discovery omits hidden entries
unless `includeHidden` is set. It always skips blocked paths and separately
ask-scoped subtrees. Grep passes bytes from already authorized, descriptor-read
text files to `/usr/bin/rg` over standard input; ripgrep does not walk the host
filesystem. Grep returns one-based line numbers. A UTF-8 read and an individual
grep input are limited to 256 KiB. Trees are bounded by depth (24), entries (256)
and visited names (1,024). Transfers and snapshots are bounded to 1 MiB per
file and 8 MiB total. Operations that exceed safety bounds can fail.

## Protection and stale plans

The helper runs in isolated Python mode with a minimal environment. It opens
each path component through its parent descriptor, with no link following,
then checks the descriptor type and mount ID. Flo treats the system mount
anchors `/home`, `/tmp`, `/mnt`, `/media`, and `/srv` as trusted, and rejects
mount crossings beneath them. `/var/tmp` is also eligible if it can be reached
without an extra mount crossing. System paths outside these bases are blocked.
Symlinks, multiply linked regular files, sockets, and other special files
cannot be used for direct operations or followed during discovery.

Protected paths include Flo's state directories (including the command quota
helper) and active data overrides,
the app checkout, Git internals, agent and shell configuration, and common
private key filenames and formats. A sensitive path such as `.env` or `.ssh`
can only be the direct target of `file_info`, and that operation requires a
fresh approval. Its descendants and contents are unavailable. The content
check also refuses recognizable private-key material with an ordinary
filename; it cannot infer that arbitrary text or unknown encodings are secret.

The deny list includes `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.oci`,
`.git-credentials`, `.netrc`, `.mozilla`, `.password-store`, browser credential
databases, shell startup files and agent installations. Sensitive directories
include `.ssh`, `.config`, `.local` and `.cache`; the descendant ban covers
`.config/gh`, `.config/gcloud` and `.local/share/keyrings`. See `PROTECTED_NAMES`,
`SENSITIVE_NAMES`, `KEY_SUFFIXES` and `KEY_CONTENT` in `server/fs-linux.py`.
Recursive discovery skips common build, package and virtual environment trees.

Plans are single-use and bind canonical paths to the identity of each ancestor
and the leaf's revision. Execution recalculates the plan, and operations
recheck identities when opening, before mutating, and after reads. A changed
target or parent requires a fresh plan. Replacements use prepared temporary
files; new targets and moves are installed with a kernel no-replace rename.
A multi-path change preflights all its inputs; it is not a filesystem
transaction, so cancellation, a concurrent writer, or an I/O failure can
leave some changes applied. Linux provides no atomic compare-inode-and-unlink
or compare-inode-and-replace operation; a process with independent write
access to the same parent can still race the final directory-entry syscall.

## Command snapshots

`snapshot` copies an authorized directory into a private, empty staging
directory. It omits protected, sensitive, denied, unapproved ask-scoped,
and unsafe entries. An `extra` grant names an explicitly approved path;
an approved directory covers descendants within the same ask scope, unless
a more specific ask scope requires its own grant. The caller mounts a wholly
read-only snapshot read-only and skips writeback. A snapshot containing both
writable and read-only entries fails before staging its contents.

After execution exits, the single-use commit function verifies the source
manifest and proposed changes before writing back. It refuses unsafe or
protected staged entries, stale host content, and removal of directories
that contain excluded entries. File changes and additions and deletions
within the approved snapshot are supported; changing an existing path from
a file to a directory or the reverse is rejected. Writeback has the same
multi-path atomicity limit as structured patches.

Run `node --test tests/filesystem.test.mjs` for synthetic fixtures covering
the tool set, scope restrictions, stale plans, search, and snapshot writeback.
