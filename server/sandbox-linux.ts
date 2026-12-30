import { execFile } from 'node:child_process'
import { access, open, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const toolEnv = { PATH: '/usr/bin:/bin', LANG: 'C' }
export const version = '0.179.0'
export const bubblewrap = '/usr/bin/bwrap'
export const managerEnv = {
  PATH: '/usr/bin:/bin',
  LANG: 'C',
  XDG_RUNTIME_DIR: `/run/user/${process.getuid?.() ?? -1}`,
}
const memory = 256 * 1024 * 1024
const fileSize = 16 * 1024 * 1024
const tasks = 32
const openFiles = 128
export const maxTimeoutMs = 120_000
export const limits = '256 MiB RAM, no swap, 32 tasks, 1 CPU, 512 MiB cumulative writes, 16 MiB per file, 128 descriptors, 32 MiB private temp, 256 KiB output, up to 120 s'

const tools = [
  'bash', 'cat', 'chmod', 'cmp', 'cp', 'cut', 'date', 'dd', 'find', 'grep', 'head',
  'ls', 'mkdir', 'mktemp', 'mv', 'od', 'readlink', 'rm', 'sed', 'setsid', 'sleep',
  'sort', 'stat', 'tail', 'touch', 'tr', 'uniq', 'wc',
]

async function pythonMounts() {
  const python = '/usr/bin/python3'
  const { stdout } = await exec(python, [
    '-I', '-S', '-B', '-c',
    'import json,sys,sysconfig; print(json.dumps([sysconfig.get_path("stdlib"), sys.path, sorted(sys.stdlib_module_names)]))',
  ], { cwd: '/', env: toolEnv, timeout: 2000 })
  const [stdlib, searchPaths, names] = JSON.parse(stdout) as [string, string[], string[]]
  if (!/^\/usr\/lib(?:64)?\/python3\.\d+$/.test(stdlib)) {
    throw new Error('Python must use the distro standard library under /usr/lib or /usr/lib64.')
  }
  const modules = new Set(names)
  for (const name of ['ensurepip', 'idlelib', 'tkinter', '_tkinter', 'turtle', 'turtledemo', 'venv']) {
    modules.delete(name)
  }
  const mounts = ['--ro-bind', python, python, '--symlink', 'python3', '/usr/bin/python']
  const binaries = [python]
  for (const entry of await readdir(stdlib, { withFileTypes: true })) {
    const module = entry.name.replace(/\.py$/, '')
    if (!modules.has(module) && !/^_sysconfig(?:data|_vars)_[\w.-]+\.(?:py|json)$/.test(entry.name)) continue
    const path = join(stdlib, entry.name)
    const source = await realpath(path)
    if (source.startsWith(`${stdlib}/`)) mounts.push('--ro-bind', source, path)
  }
  for (const extensions of searchPaths.filter(path => /^\/usr\/lib(?:64)?\/python3\.\d+\/lib-dynload$/.test(path))) {
    for (const file of await readdir(extensions)) {
      if (!file.endsWith('.so') || !modules.has(file.split('.')[0])) continue
      const path = join(extensions, file)
      const source = await realpath(path)
      if (!source.startsWith(`${extensions}/`)) continue
      binaries.push(source)
      mounts.push('--ro-bind', source, path)
    }
  }
  return { mounts, binaries }
}

export async function prepareMounts() {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch) || !process.getuid?.()) {
    throw new Error('An unprivileged Linux x64 or ARM64 user is required.')
  }
  const { homedir, uid } = userInfo()
  const home = await realpath(homedir)
  const userBinary = join(home, '.local/bin/codex')
  const releaseBinary = join(home, '.codex/packages/standalone/releases',
    `${version}-${process.arch === 'x64' ? 'x86_64' : 'aarch64'}-unknown-linux-musl/bin/codex`)
  const distroBinary = '/usr/bin/codex'
  // The OS account database, not HOME/PATH or the model, selects the user installation.
  const codex = await realpath(userBinary).catch(() => realpath(distroBinary)).catch(() => {
    throw new Error('The standalone Codex CLI was not found in the supported installation locations.')
  })
  if (![userBinary, releaseBinary, distroBinary].includes(codex)) {
    throw new Error('The Codex executable resolves outside the pinned installation locations.')
  }
  const binary = await stat(codex)
  if (!binary.isFile() || ![0, uid].includes(binary.uid) || (binary.mode & 0o6022) !== 0) {
    throw new Error('The Codex binary ownership or mode is unsuitable.')
  }
  const file = await open(codex, 'r')
  try {
    const magic = Buffer.alloc(4)
    await file.read(magic)
    if (!magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) throw new Error('A native Codex Linux executable is required.')
  } finally {
    await file.close()
  }
  if ((await stat(bubblewrap).catch(() => { throw new Error('System Bubblewrap is required.') })).mode & 0o6000) {
    throw new Error('Flo requires unprivileged, non-setuid Bubblewrap.')
  }

  const python = await pythonMounts()
  const mounts = ['--ro-bind', codex, '/flo-codex', '--symlink', 'usr/bin', '/bin', ...python.mounts]
  const libraries = new Set<string>()
  const commands = tools.map(tool => `/usr/bin/${tool}`)
  for (const path of commands) {
    await access(path)
    mounts.push('--ro-bind', path, path)
  }
  // ldd only inspects trusted distribution binaries and stdlib extensions.
  const { stdout } = await exec('/usr/bin/ldd', [...commands, ...python.binaries], { env: toolEnv, cwd: '/', timeout: 5000 })
  for (const line of stdout.split('\n')) {
    if (line.includes('=> not found')) throw new Error('A sandbox system tool has an unresolved library.')
    if (!/^\s/.test(line)) continue
    const paths = line.match(/\/(?:usr\/)?lib(?:64)?\/[^\s()]+/g) ?? []
    for (const library of paths) libraries.add(library)
  }
  for (const library of libraries) mounts.push('--ro-bind', await realpath(library), library)
  return mounts
}

export function serviceArgs(unit: string, timeoutMs: number, marker: string) {
  return [
    '--user', '--pipe', '--wait', '--quiet', '--collect', '--expand-environment=no', `--unit=${unit}`,
    '-p', 'Type=exec', '-p', 'WorkingDirectory=/', '-p', 'NoNewPrivileges=yes',
    '-p', 'KillMode=control-group', '-p', 'TimeoutStartSec=5s', '-p', 'TimeoutStopSec=1s',
    '-p', `RuntimeMaxSec=${timeoutMs + 5000}ms`,
    '-p', `MemoryMax=${memory}`, '-p', 'MemorySwapMax=0', '-p', `TasksMax=${tasks}`,
    '-p', 'CPUQuota=100%', '-p', 'LimitCORE=0', '-p', `LimitFSIZE=${fileSize}`,
    '-p', `LimitNOFILE=${openFiles}`, '-p', 'SystemCallArchitectures=native',
    '-p', 'SystemCallFilter=~@keyring',
    '--', '/usr/bin/env', '-i', '/usr/bin/bash', '--noprofile', '--norc', '-c',
    // This fixed gate runs in the unit. Until it's fed an argv, nothing gets executed.
    'printf "%s\\n" "$$"; mapfile -d "" -t argv; [[ ${argv[-1]-} == "$2" ]] || exit 1; unset \'argv[-1]\'; exec "$1" "${argv[@]}" </dev/null',
    'flo-gate', '/usr/bin/unshare', marker,
  ]
}

export async function verifyService(pid: string, unit: string) {
  if (!/^[1-9][0-9]{0,9}$/.test(pid)) throw new Error('Invalid sandbox launcher response.')
  const [cgroup, processLimits, status] = await Promise.all([
    readFile(`/proc/${pid}/cgroup`, 'utf8'),
    readFile(`/proc/${pid}/limits`, 'utf8'),
    readFile(`/proc/${pid}/status`, 'utf8'),
  ])
  const group = cgroup.trim().match(/^0::(\/[\w./@:\\-]+)$/)?.[1]
  if (!group?.endsWith(`/${unit}`) || group.split('/').includes('..')) {
    throw new Error('A dedicated cgroup v2 unit is required.')
  }
  const groupRoot = `/sys/fs/cgroup${group}`
  const [mem, swap, pids, cpu] = await Promise.all(['memory.max', 'memory.swap.max', 'pids.max', 'cpu.max'].map(
    file => readFile(join(groupRoot, file), 'utf8').then(text => text.trim()),
  ))
  const [quota, period] = cpu.split(/\s+/).map(Number)
  if (mem !== String(memory) || swap !== '0' || pids !== String(tasks) || !(quota > 0 && quota <= period)
      || !new RegExp(`^Max file size\\s+${fileSize}\\s+${fileSize}\\s`, 'm').test(processLimits)
      || !new RegExp(`^Max open files\\s+${openFiles}\\s+${openFiles}\\s`, 'm').test(processLimits)
      || !/^Max core file size\s+0\s+0\s/m.test(processLimits)
      || !/^NoNewPrivs:\s+1$/m.test(status) || !/^Seccomp:\s+2$/m.test(status)) {
    throw new Error('The required sandbox resource limits are not enforced.')
  }
  return groupRoot
}

export async function groupIsEmpty(path: string) {
  try {
    return /^populated 0$/m.test(await readFile(join(path, 'cgroup.events'), 'utf8'))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export function commandArgs(mounts: string[], root: string, cwd: string, command: string, readOnly: boolean, marker: string) {
  if (!isAbsolute(root) || root === '/') throw new Error('A private absolute snapshot directory is required.')
  return [
    '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
    '--unshare-cgroup', '--disable-userns', '--cap-drop', 'ALL', '--new-session', '--die-with-parent',
    '--hostname', 'flo', '--clearenv',
    '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'HOME', '/nonexistent', '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'PYTHONNOUSERSITE', '1', '--setenv', 'PYTHONDONTWRITEBYTECODE', '1',
    '--bind', join(root,'t'), '/tmp',
    '--dev-bind', '/dev/null', '/dev/null', '--dev-bind', '/dev/zero', '/dev/zero',
    '--dev-bind', '/dev/urandom', '/dev/urandom',
    ...mounts,
    readOnly ? '--ro-bind' : '--bind', join(root,'w'), '/workspace',
    '--remount-ro', '/', '--chdir', cwd,
    '--', '/usr/bin/bash', '--noprofile', '--norc', '-c',
    '[[ $(/flo-codex --version) == "$1" ]] || exit 1; shift; exec -a codex-linux-sandbox /flo-codex "$@"',
    'flo-version-check', `codex-cli ${version}`,
    '--sandbox-policy-cwd', '/workspace',
    '--permission-profile', '{"type":"managed","file_system":{"type":"restricted","entries":[]},"network":"restricted"}',
    '--apply-seccomp-then-exec', '--',
    '/usr/bin/bash', '--noprofile', '--norc', '-c',
    'printf "%s\\n" "$1" >&2; printf "%s\\n" "$1"; exec /usr/bin/bash --noprofile --norc -c "$2" flo',
    'flo-command', marker, command,
  ]
}
