# Local command sandbox

Flo runs offline commands in disposable snapshots on unprivileged Linux
x86-64 or ARM64. The server must be able to use the current account's systemd
user manager and cgroup v2 memory, PID and CPU controllers. Flo fails closed
when the execution path, resource limits or cleanup cannot be verified.

The read-only profile mounts the snapshot read-only and skips writeback.
Private, size-capped `/tmp` remains available for scratch files. Expanding
the default profile to workspace access requires fresh approval and cannot
override a read-only scope. Status, output and cancellation handles belong
to one run. Paired devices cannot use command tools.

Built-in filesystem access and command snapshots cannot access Flo's private
application state, including `<private-data-directory>/skills`, even when
workspace scopes are broad. Skill loading is separate from the command sandbox
and grants no command or filesystem permissions. See [Skills](SKILLS.md).

## Setup

- Use the native, standalone **Codex CLI 0.179.0** for Linux. Flo supports the
  standalone install at `~/.local/bin/codex` (including its standard versioned
  target under `~/.codex/packages/standalone/releases/`) or a native executable
  at `/usr/bin/codex`. An npm shell wrapper or a binary found elsewhere on
  `PATH` is not supported. Flo does not install or update any dependency.
- The system must provide `/usr/bin/bwrap` with unprivileged user namespaces,
  `/usr/bin/systemd-run`, `/usr/bin/systemctl`, `/usr/bin/ldd`, distribution Bash
  and the core file utilities listed in `server/sandbox-linux.ts`.
- Provide distribution CPython 3.10 or newer at `/usr/bin/python3`, with its
  standard library in `/usr/lib/python3.x` or `/usr/lib64/python3.x`. Both
  `python3` and `python` are available. For example, use
  `python3 -S -B -m unittest` from the snapshot. The interpreter has read-only
  standard-library modules and their shared-library dependencies. Host
  site-packages and user site directories are absent, and bytecode writes are
  disabled by default. GUI and package/virtual-environment bootstrap modules
  are not mounted.
- Flo uses the account in the OS user database, and the user manager at the OS
  runtime directory, rather than a model-provided `HOME`, `PATH` or D-Bus
  address. The Codex installation and distro utilities must be trusted local
  installations. Keep `~/.local/bin/codex`, `~/.codex` and any relevant system
  executable/library locations out of writable scopes.

At startup Flo uses `/usr/bin/cc` and libfuse3 development files to build
`server/quota.c` once in a new private directory under Flo's protected data
directory. This location must allow execution. The helper runs outside the
workload's filesystem restrictions. Trust the checkout before starting Flo.
Source edits take effect on restart. The probe and all jobs use the same
binary. A failed build or probe leaves commands disabled until restart,
even if a previous build exists. Other tools remain available.

`probeSandbox()` starts the same launcher against a read-only synthetic
snapshot. It checks startup, cgroup enforcement, basic file access and that
creating an IP socket returns `EPERM`. Run `node --test tests/sandbox.test.mjs`
to exercise the setup. The live cases report skips when the runtime is
unavailable.

## Boundary and limits

Bubblewrap mounts only the requested snapshot at `/workspace`, the listed
read-only runtime files, minimal device nodes and private `/tmp`. The snapshot
bind is read-only or writable as approved. The root filesystem is read-only,
with no host home, procfs, sysfs, runtime sockets or inherited environment.
The new user, PID, network, IPC, UTS and cgroup namespaces, dropped
capabilities and `no_new_privs` are mandatory. Codex's network-restricted
seccomp stage denies IP sockets and socket connection/binding, including Unix
socket connections; private Unix socket pairs remain possible. The shell only
receives an untrusted command argument after all boundaries are established.

Each invocation runs in a transient systemd service: at most 256 MiB of RAM,
no swap, 32 tasks and one CPU of bandwidth. Each file write is limited to
16 MiB per file and each process to 128 open descriptors, with core dumps
disabled. Private `/tmp` has a 32 MiB limit. Flo streams up to 256 KiB of
combined stdout and stderr, and the launcher allows a workload timeout of up
to 120 seconds. Normal exit, cancellation and timeout require teardown of the
entire unit, including detached descendants. If Flo cannot confirm cleanup,
it rejects the result and disables further commands until the server restarts.

Each launch needs `/dev/fuse` and util-linux `unshare`. The quota helper
mounts the snapshot inside the unit's private user and mount namespaces. A
single direct-I/O handler charges all descendants before backing writes:
512 MiB cumulative including scratch (also capped at 32 MiB), sparse
growth, overwrites and 4 KiB per create or rename. Initial snapshot bytes
are free. Deletion never refunds credit. This measures logical writes;
host filesystem metadata and allocation overhead vary. Links, preallocation
and shared writable mappings are unsupported. Exhaustion prevents sync
even if caught. Missing enforcement or completion evidence fails closed.
Restart checks abandoned job units before removing their staging.
Remote commands remain disabled pending independent review.

Local command traces retain bounded stdout and stderr separately from
initialization or infrastructure diagnostics. A normal nonzero exit can
still sync validated changes. Exit 127 with the shell's missing-command
diagnostic is labeled separately; an explicit `exit 127` alone remains a
nonzero exit. Timeout and cancellation skip normal writeback.

Flo validates the resulting snapshot before sync. The caller must provide a
private, single-use snapshot free of protected files, special entries,
symlinks, hard links and nested mounts; validation and sync are outside the
launcher.

## Upstream and licensing

The implementation targets
[Codex `rust-v0.179.0`](https://github.com/openai/codex/releases/tag/rust-v0.179.0)
(`def35dcf1e9d26e96d542cbe87d9db15d088cb6b`). The pinned
[`linux_run_main.rs`](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/linux-sandbox/src/linux_run_main.rs)
and
[`seccomp.rs`](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/linux-sandbox/src/seccomp.rs)
define the private helper interface used here. Flo checks `codex-cli 0.179.0`
inside Bubblewrap and invokes the same mounted binary with
`argv[0] = codex-linux-sandbox`, `--apply-seccomp-then-exec` and a fixed
managed, network-restricted profile. Flo supplies Bubblewrap's filesystem
policy rather than loading Codex CLI user configuration. Revalidate this
private interface and rerun the live tests before changing the pin.

Flo invokes installed tools and does not redistribute them. Codex is
[Apache-2.0](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/LICENSE);
Bubblewrap is [LGPL-2.0-or-later](https://github.com/containers/bubblewrap/blob/main/COPYING).
