import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, join } from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import { StringDecoder } from 'node:string_decoder'
import { commandArgs, groupIsEmpty, limits, managerEnv, maxTimeoutMs, prepareMounts, serviceArgs, verifyService, version } from './sandbox-linux.ts'

type Stream = 'stdout' | 'stderr'
type SandboxOptions = {
  quotaBytes?:number
  job?:string
  root: string
  cwd: string
  command: string
  readOnly: boolean
  timeoutMs: number
  signal: AbortSignal
  onOutput: (stream: Stream, text: string) => void
}

type Result = { exitCode: number | null; timedOut: boolean; truncated: boolean }
export type SandboxRunner = (options: SandboxOptions) => Promise<Result>
const outputLimit = 256 * 1024
const startupTimeout = 5_000
const cleanupTimeout = 7_000

let mounting: ReturnType<typeof prepareMounts> | undefined
let cleanupUnverified = false

export class SandboxInitializationError extends Error {}

export class SandboxCleanupError extends Error {
  readonly exitCode: number | null
  readonly truncated: boolean
  constructor(exitCode: number | null = null, truncated = false) {
    super('Sandbox cleanup could not be verified. Further commands are disabled until Flo restarts.')
    this.name = 'SandboxCleanupError'
    this.exitCode = exitCode
    this.truncated = truncated
  }
}

function systemMounts() {
  mounting ??= prepareMounts().catch(error => {
    mounting = undefined
    throw new SandboxInitializationError(error?.constructor === Error && !('code' in error) ? error.message
      : 'The required system tools and libraries are unavailable.')
  })
  return mounting
}

function controlUnit(args: string[]) {
  return new Promise<string | null>(resolve => {
    execFile('/usr/bin/systemctl', ['--user', ...args], {
      env: managerEnv, cwd: '/', timeout: 4000, killSignal: 'SIGKILL',
    }, (error, stdout) => resolve(error ? null : stdout))
  })
}

async function verifyTeardown(unit: string, group?: string) {
  // The kernel's cgroup state is authoritative once we know the service path.
  if (group) return groupIsEmpty(group)
  const status = await controlUnit(['show', '--property=ActiveState,ControlGroup', unit])
  return status != null && /^ActiveState=(?:inactive|failed)$/m.test(status) && /^ControlGroup=$/m.test(status)
}

const maxWrites=512*1024*1024
export class SandboxQuotaError extends Error {}
export async function recoverCommands(state:string) {
  for(const name of await readdir(state)) {
    const match=/^(command|quota)-(\d+)-([a-f0-9-]{36})$/.exec(name)
    if(!match) continue
    try {process.kill(Number(match[2]),0);continue}
    catch(error) {if((error as NodeJS.ErrnoException).code!=='ESRCH') throw error}
    if(match[1]==='command') {
      const unit=`flo-sandbox-${match[3]}.service`
      await controlUnit(['stop',unit])
      if(!await verifyTeardown(unit)) throw new SandboxCleanupError()
    }
    await rm(join(state,name),{recursive:true,force:true})
  }
}

// One private build per service. Neither the probe nor a job can select a
// helper path, compile source, or fall back to a previous service's binary.
export async function startSandbox(state: string) {
  await recoverCommands(state)
  const dir = join(state, `quota-${process.pid}-${randomUUID()}`)
  await mkdir(dir, {mode: 0o700})
  const close = () => rm(dir, {recursive: true, force: true})
  const helper = join(dir, 'quota')
  try {
    await promisify(execFile)('/usr/bin/cc', ['-O2', fileURLToPath(new URL('./quota.c',import.meta.url)), '-lfuse3', '-o', helper],
      {cwd:dir, env:{PATH:'/usr/bin:/bin',TMPDIR:dir}, timeout:5000})
    await chmod(helper, 0o500)
    const built = await lstat(helper, {bigint:true})
    const run: SandboxRunner = async options => {
      const current = await lstat(helper, {bigint:true}).catch(() => undefined)
      if (!current?.isFile() || current.dev !== built.dev || current.ino !== built.ino || current.ctimeNs !== built.ctimeNs)
        throw new SandboxInitializationError('Quota helper changed or missing. Restart Flo.')
      return sandbox(options, helper)
    }
    const status = await probeSandbox(run, dir)
    if (status.available) return {status, run, close}
    await close()
    return {status}
  } catch {
    await close()
    return {status: {available:false, version, limits,
      detail:'Cannot build quota helper. Check C compiler and libfuse3 development files, then restart Flo.'}}
  }
}

async function sandbox(options: SandboxOptions, helper: string): Promise<Result> {
  const id=options.job??randomUUID()
  const dir=options.job?resolve(options.root,'..','quota'):await mkdtemp(join(dirname(helper),'job-'))
  if(options.job) await mkdir(dir,{mode:0o700})
  try {
    return await launch(options,id,dir,helper)
  } finally {await rm(dir,{recursive:true,force:true})}
}

async function launch(options: SandboxOptions,id:string,dir:string,helper:string): Promise<Result> {
  const { command, readOnly, signal, onOutput, timeoutMs } = options
  if (cleanupUnverified) throw new SandboxCleanupError()
  if (signal.aborted) return { exitCode: null, timedOut: false, truncated: false }
  const cwd = options.cwd || '.'
  if (!isAbsolute(options.root) || isAbsolute(cwd) || cwd.split('/').includes('..')) {
    throw new SandboxInitializationError('Sandbox cwd must be relative to its snapshot.')
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs
      || command.includes('\0') || Buffer.byteLength(command) > 96 * 1024) {
    throw new SandboxInitializationError('Sandbox command or timeout exceeds the supported limits.')
  }

  const [mounts, { root, workspaceCwd }] = await Promise.all([
    systemMounts(),
    (async () => {
      try {
        const root = await realpath(options.root)
        const path = await realpath(resolve(root, cwd))
        const rel = relative(root, path)
        if (root === '/' || rel === '..' || rel.startsWith('../') || !(await stat(path)).isDirectory()) throw new Error()
        return { root, workspaceCwd: rel ? `/workspace/${rel}` : '/workspace' }
      } catch {
        throw new SandboxInitializationError('Sandbox snapshot or working directory is invalid.')
      }
    })(),
  ])
  if (cleanupUnverified) throw new SandboxCleanupError()
  if (signal.aborted) return { exitCode: null, timedOut: false, truncated: false }

  const quota=options.quotaBytes??maxWrites
  if(!Number.isSafeInteger(quota)||quota<1||quota>maxWrites) throw new SandboxInitializationError('Invalid command write quota.')
  await Promise.all(['mount','tmp'].map(name=>mkdir(join(dir,name),{mode:0o700})))
  signal.throwIfAborted()
  const unit = `flo-sandbox-${id}.service`
  const marker = `flo-command-${id}`
  const mount=join(dir,'mount')
  const argv = ['--map-current-user','--mount','--keep-caps',helper,root,join(dir,'tmp'),mount,
    readOnly?'read':'write',String(quota),join(dir,'status'),'/usr/bin/bwrap',
    ...commandArgs(mounts, mount, workspaceCwd, command, readOnly, marker)]
  const input = `${argv.join('\0')}\0${id}\0`

  return new Promise<Result>((resolve, reject) => {
    const child = spawn('/usr/bin/systemd-run', serviceArgs(unit, timeoutMs, id), {
      env: managerEnv, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'],
    })
    const decoders = { stdout: new StringDecoder(), stderr: new StringDecoder() }
    let state: 'gate' | 'verifying' | 'helper' | 'command' = 'gate'
    let group: string | undefined
    let header = ''
    let stderrHeader = Buffer.alloc(0)
    let stderrReady = false
    const boundary = Buffer.from(`${marker}\n`)
    let remaining = outputLimit
    let truncated = false
    let stopped = false
    let timedOut = false
    let exitCode: number | null = null
    let failure: Error | undefined
    let cleanup: NodeJS.Timeout | undefined
    let stopping: Promise<string | null> | undefined
    let timer = setTimeout(() => fail('Sandbox startup timed out.'), startupTimeout)

    function unverified() {
      cleanupUnverified = true
      reject(new SandboxCleanupError(exitCode, truncated))
    }

    function fail(message: string) {
      failure = state === 'command' || stderrReady ? new Error(message) : new SandboxInitializationError(message)
      stop()
    }

    function stop() {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      child.stdin.destroy()
      stopping = controlUnit(['stop', unit])
      // Never report a usable snapshot if the manager did not complete the unit.
      cleanup = setTimeout(() => {
        child.kill('SIGKILL')
        child.stdout.destroy()
        child.stderr.destroy()
        signal.removeEventListener('abort', stop)
        unverified()
      }, cleanupTimeout)
    }

    function output(stream: Stream, data: Buffer) {
      if (stopped) return
      const accepted = data.subarray(0, remaining)
      remaining -= accepted.length
      truncated ||= accepted.length !== data.length
      const text = decoders[stream].write(accepted)
      if (text) {
        try { onOutput(stream, text) } catch { fail('Sandbox output callback failed.') }
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (state === 'command') return output('stdout', chunk)
      if (stopped) return
      const eol = chunk.indexOf(10)
      const line = eol < 0 ? chunk : chunk.subarray(0, eol)
      if (header.length + line.length > 80) return fail('Unexpected sandbox launcher response.')
      header += line.toString('ascii')
      if (eol < 0) return

      if (state === 'gate') {
        const pid = header
        header = ''
        state = 'verifying'
        void verifyService(pid, unit).then(path => {
          if (stopped) return
          group = path
          state = 'helper'
          child.stdin.end(input)
        }, () => {
          if (!stopped) fail('Sandbox resource limits could not be verified.')
        })
      } else if (state === 'helper' && header === marker) {
        state = 'command'
        clearTimeout(timer)
        timer = setTimeout(() => {
          timedOut = true
          stop()
        }, timeoutMs)
        output('stdout', chunk.subarray(eol + 1))
      } else {
        fail('Sandbox helper did not confirm startup.')
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      // Startup diagnostics can contain host paths. Only pass through workload output.
      if (stopped) return
      if (stderrReady) return output('stderr', chunk)
      const bytes = Buffer.concat([stderrHeader, chunk])
      const offset = bytes.indexOf(boundary)
      if (offset < 0) {
        stderrHeader = bytes.subarray(Math.max(0, bytes.length - boundary.length + 1))
        return
      }
      stderrReady = true
      output('stderr', bytes.subarray(offset + boundary.length))
    })
    child.stdin.on('error', () => {
      if (!stopped) fail('Sandbox launcher closed its input early.')
    })
    child.on('error', () => {
      if (!stopped) fail('The user systemd sandbox launcher is unavailable.')
    })
    child.on('close', async code => {
      if (!stopped && state === 'command') exitCode = code
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      await stopping
      if ((group || stopped) && !await verifyTeardown(unit, group)) {
        await controlUnit(['stop', unit])
        if (!await verifyTeardown(unit, group)) {
          clearTimeout(cleanup)
          return unverified()
        }
      }
      clearTimeout(cleanup)
      if (!stopped && !truncated && state === 'command') {
        for (const stream of ['stdout', 'stderr'] as const) {
          const tail = decoders[stream].end()
          if (!tail) continue
          try { onOutput(stream, tail) } catch { failure = new Error('Sandbox output callback failed.') }
        }
      }
      if (!failure && !stopped && state !== 'command') {
        failure = new SandboxInitializationError('Sandbox did not start. Check systemd, unprivileged FUSE, Bubblewrap and the pinned standalone Codex CLI.')
      }
      if(!failure && !stopped) {
        const result=await readFile(join(dir,'status'),'utf8').catch(()=>'')
        if(result==='full') failure=new SandboxQuotaError('Command write quota exceeded. No changes applied.')
        else if(result!=='done') failure=new SandboxInitializationError('Command quota verification failed.')
      }
      if (failure) reject(failure)
      else resolve({ exitCode, timedOut, truncated })
    })
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
  })
}

async function probeSandbox(run: SandboxRunner, dir: string) {
  let root: string | undefined
  try {
    root = await mkdtemp(join(dir,'probe-'))
    await writeFile(`${root}/probe`, 'flo\n')
    let output = ''
    const result = await run({
      root, cwd: '.', readOnly: true, timeoutMs: 1000, signal: new AbortController().signal,
      command: `
        [[ $PWD == /workspace && $HOME == /nonexistent && ! -e /proc && ! -e /run && ! -e /home && $(cat probe) == flo ]] || exit 1
        python3 -I -S -B - <<'PY'
import errno
import socket
try:
    socket.socket()
except OSError as error:
    if error.errno != errno.EPERM:
        raise
else:
    raise RuntimeError("Creating an IP socket must be denied")
print("ready")
PY`,
      onOutput: (stream, text) => { if (stream === 'stdout') output += text },
    })
    if (result.exitCode !== 0 || output !== 'ready\n') throw new Error('The sandbox self-test did not pass.')
    return { available: true, detail: 'Codex seccomp, Bubblewrap isolation and systemd resource limits are active.', version, limits }
  } catch (error) {
    const detail = error instanceof Error && !('code' in error) ? error.message : 'Could not prepare the sandbox self-test.'
    return { available: false, detail, version, limits }
  } finally {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}
