import { mkdir, rm } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import type { Execution, Trace } from '../src/agentTypes.ts'
import { snapshot, type Policy } from './filesystem.ts'
import { type SandboxRunner, SandboxCleanupError, SandboxInitializationError, SandboxQuotaError } from './sandbox.ts'
import { check, PublicError } from './persistence.ts'
import { streamingText, scrub } from './redact.ts'
import type { Prepared, ToolSpec } from './registry.ts'

const idField = { type: 'string', maxLength: 64 }
export const commandTools: ToolSpec[] = [
  {
    name: 'exec_command',
    description: 'Run shell syntax offline in a snapshot of cwd. Wait by default; waitMs returns a run-local handle. Only writable snapshots sync changes on normal exit.',
    inputSchema: {
      type: 'object', required: ['command'], additionalProperties: false, properties: {
        command: { type: 'string', minLength: 1, maxLength: 8192 },
        cwd: { type: 'string', maxLength: 1024, description: 'Workspace-relative project directory, or exact configured scope.' },
        timeout: { type: 'integer', minimum: 1, maximum: 120, description: 'Seconds' },
        waitMs: { type: 'integer', minimum: 0, maximum: 60000 },
        description: { type: 'string', maxLength: 400 },
        profile: { enum: ['read','workspace'] },
        network: { type: 'boolean', description: 'Network expansion unavailable.' },
      },
    },
  },
  ...['status','output','cancel'].map(action => ({
    name: 'exec_' + action, description: `${action} for a command handle in this run.`,
    inputSchema: {type:'object', required:['id'], additionalProperties:false, properties:{id:idField}},
  })),
]
type CommandExecution = Execution & { detail?: string }
type Task = { info: CommandExecution; stop: AbortController; done: Promise<void> }
const inside = (base: string, path: string) => {
  const rel = relative(base,path)
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}

// Handles live only for the enclosing Agent. Neither stdout nor command text
// is ever passed as a launcher option or interpreted by the host shell.
export class Commands {
  private jobs = new Map<string,Task>()
  private closed = false
  private secrets: string[]
  private sandbox: SandboxRunner
  constructor(secrets: string[], sandbox: SandboxRunner) {
    this.secrets = secrets
    this.sandbox = sandbox
  }
  async close() {
    this.closed = true
    for (const job of this.jobs.values()) job.stop.abort()
    await Promise.allSettled([...this.jobs.values()].map(job => job.done))
    this.jobs.clear()
  }
  prepare(policy: Policy, profile: 'read'|'workspace', name: string, args: Record<string,unknown>,
    trace: Trace, update: () => void, runSignal: AbortSignal, limit: number): Prepared {
    if (name !== 'exec_command') {
      const job = this.jobs.get(String(args.id))
      check(job, 'Unknown execution in this run.')
      return {invoke: async () => {
        if (name === 'exec_cancel') { job.stop.abort(); await job.done }
        const {stdout,stderr,...info} = job.info
        return {structuredContent: name === 'exec_status' ? info : job.info}
      }}
    }
    check(!args.network, 'Command networking is unavailable. Use web_fetch for public pages.')
    const dir = String(args.cwd || '.')
    check(!dir.includes('\0') && !dir.split('/').includes('..') && !String(args.command).includes('\0'))
    const source = resolve(policy.root, dir.replace(/^~\//, policy.home + '/'))
    const external = !inside(policy.root, source)
    const scopes = policy.scopes.filter(s => s.enabled && inside(s.path,source))
    check(!external || scopes.some(s => s.path === source), 'Additional command directories require an exact configured scope.')
    check(!scopes.some(s => s.mode === 'deny'),
      'This scope cannot be mounted. Use an individually approved filesystem operation.')
    const ask = scopes.some(s=>s.mode==='ask')
    const readOnly = args.profile === 'read' || scopes.some(s => s.mode === 'read') || (profile === 'read' && args.profile !== 'workspace')
    const expansion = ask || external || (profile === 'read' && !readOnly)
    const seconds = Math.min(120, limit, Number(args.timeout ?? limit))
    const label = readOnly ? 'Read only' : 'Workspace access'
    const display = external ? source : `~/.flo/workspace/${relative(policy.root,source)}`
    const details = `${label} · snapshot of ${display} only · network off · ${seconds}s timeout` +
      (expansion ? '\nAdditional access for this invocation only.' : '')
    return { onceOnly: expansion, policy: details, invoke: async (_,__,signal) => {
      check(!this.closed && ![...this.jobs.values()].some(j => j.info.state === 'running'), 'A command is still running.')
      check(this.jobs.size < 32, 'Run command handle limit reached.')
      const stop = new AbortController()
      const info: CommandExecution = {id:crypto.randomUUID(),profile:label,stdout:'',stderr:'',truncated:false,state:'running'}
      trace.execution = info
      const deadline = AbortSignal.timeout(seconds * 1000)
      const combined = AbortSignal.any([signal, stop.signal, runSignal, deadline])
      const done = this.run(info,policy,source,String(args.command),readOnly,seconds,combined,update,ask)
        .then(state => { info.state = state })
        .catch(error => {
          info.exitCode ??= null
          if (error instanceof SandboxCleanupError) {
            info.exitCode = error.exitCode
            info.truncated ||= error.truncated
          } else if (combined.aborted) {
            const reason = combined.reason
            info.state = reason instanceof DOMException && reason.name === 'TimeoutError' ? 'timed out' : 'cancelled'
            return
          }
          info.state = error instanceof SandboxInitializationError ? 'sandbox initialization failed' : 'infrastructure failure'
          if(error instanceof SandboxQuotaError) info.state='write quota exceeded'
          info.detail = error instanceof PublicError || error instanceof SandboxCleanupError || error instanceof SandboxInitializationError || error instanceof SandboxQuotaError
            ? scrub(error.message,this.secrets) : 'Command infrastructure failed. Changes may not have been applied.'
        }).finally(() => { if (!this.closed) update() })
      this.jobs.set(info.id,{info,stop,done})
      if (typeof args.waitMs === 'number') {
        let timer: ReturnType<typeof setTimeout> | undefined
        try { await Promise.race([done,new Promise<void>(resolve => {timer=setTimeout(resolve, Number(args.waitMs))})]) }
        finally { clearTimeout(timer) }
      } else await done
      return {structuredContent:info, isError: !['completed','running'].includes(info.state)}
    }}
  }
  private async run(info: Execution, policy: Policy, source: string, command: string, readOnly: boolean,
    seconds: number, signal: AbortSignal, update: () => void, ask: boolean) {
    const start = performance.now()
    const job=crypto.randomUUID()
    const dir=join(policy.state,`command-${process.pid}-${job}`)
    await mkdir(dir,{mode:0o700})
    const stage=join(dir,'snapshot')
    try {
      await mkdir(stage,{mode:0o700})
      signal.throwIfAborted()
      const commit = await snapshot(policy,source,stage,signal,ask?[source]:[])
      signal.throwIfAborted()
      const chunks = {stdout:'',stderr:''}
      let last = 0
      try {
        const result = await this.sandbox({job,root:stage,cwd:'.',command,readOnly,signal,timeoutMs:seconds*1000,
          onOutput: (stream, text) => {
            const remaining = 24000 - chunks[stream].length
            if (text.length > remaining) info.truncated = true
            chunks[stream] += text.slice(0,remaining)
            if (performance.now() - last > 150) {
              info.stdout = streamingText(chunks.stdout,this.secrets)
              info.stderr = streamingText(chunks.stderr,this.secrets)
              last = performance.now()
              update()
            }
          }})
        info.exitCode = result.exitCode
        info.truncated ||= result.truncated
        if (result.timedOut) return 'timed out'
        signal.throwIfAborted()
        if (result.exitCode === null) throw new PublicError('The sandbox stopped without a command exit code.')
        if (!readOnly) await commit()
        if (result.exitCode === 127 && /: command not found\s*$/.test(chunks.stderr)) return 'command not found'
        return result.exitCode === 0 ? 'completed' : 'nonzero exit'
      } finally {
        info.stdout = streamingText(chunks.stdout,this.secrets)
        info.stderr = streamingText(chunks.stderr,this.secrets)
      }
    } finally {
      info.duration = Math.round(performance.now()-start)
      await rm(dir,{recursive:true,force:true})
    }
  }
}
