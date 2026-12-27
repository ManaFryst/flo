import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, lstatSync, readdirSync, mkdtempSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { InputMessage } from '../src/domain.ts'
import type { Run } from '../src/agentTypes.ts'

export class PublicError extends Error {}
export function check(condition: unknown, message = 'Invalid request.'): asserts condition {
  if (!condition) throw new PublicError(message)
}
const stat = (path: string) => lstatSync(path, {throwIfNoEntry:false})

// Stage a private snapshot beside the destination. An interrupted copy leaves
// the source untouched and a fresh startup can stage it again.
export function dataDirectory(home = homedir(), env = process.env) {
  const override = env.FLO_DATA_DIR || env.YAZ_DATA_DIR
  if (override) return override
  const parent = join(home, '.local/share')
  const legacy = join(parent, 'yaz')
  const target = join(parent, 'flo')
  const marker = '.flo-migration-v1'
  const source = stat(legacy)
  const dest = stat(target)
  if (!source) return target
  if (dest) {
    const flag = join(target, marker)
    check(dest.isDirectory() && stat(flag)?.isFile() && readFileSync(flag,'utf8') === 'complete\n',
      'Storage conflict: both data directories exist. Back up both and set FLO_DATA_DIR to the directory you intend to use.')
    return target
  }
  check(source.isDirectory(), 'Invalid legacy data directory. Refusing migration.')
  const stage = mkdtempSync(join(parent, '.flo-stage-'))
  function copy(from: string, to: string) {
    for (const name of readdirSync(from)) {
      const input = join(from,name), output = join(to,name)
      const info = lstatSync(input)
      if (info.isDirectory()) {
        mkdirSync(output,{mode:0o700})
        copy(input,output)
      } else {
        check(info.isFile(), 'Refusing to migrate a symlink or special file.')
        const bytes = readFileSync(input)
        writeFileSync(output,bytes,{mode:0o600,flag:'wx',flush:true})
        check(bytes.equals(readFileSync(output)), 'Migration verification failed.')
      }
    }
  }
  copy(legacy,stage)
  writeFileSync(join(stage,marker),'complete\n',{mode:0o600,flag:'wx',flush:true})
  check(!stat(target), 'Storage conflict: destination appeared during migration.')
  renameSync(stage,target)
  return target
}

export class Files {
  readonly directory: string
  constructor(dir = dataDirectory()) {
    this.directory = resolve(dir)
    check(!this.directory.startsWith(process.cwd() + sep) && this.directory !== process.cwd(), 'Keep Flo data outside the served directory.')
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const dirInfo = lstatSync(this.directory)
    check(dirInfo.isDirectory() && !(dirInfo.mode & 0o077), 'Use a dedicated private Flo directory (mode 0700).')
  }
  read<T>(name: string, initial: T): T {
    const path = join(this.directory, name + '.json')
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : initial
  }
  save(name: string, value: unknown) {
    const path = join(this.directory, name + '.json')
    const temp = path + '.' + crypto.randomUUID()
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true })
    renameSync(temp, path)
  }
}

export type RecordOfRun = { run: Run; exchanges: InputMessage[]; answer: string; scope?: string; pendingBatch?: InputMessage }
export function active(run: Run) {
  return ['generating','awaiting_approval','executing_tools'].includes(run.state)
}

// Checkpoint before dispatch. Never resume an unfinished invocation on startup.
export class Journal {
  records: RecordOfRun[]
  files: Files
  constructor(files: Files) {
    this.files = files
    this.records = files.read('runs', [])
    for (const record of this.records) {
      const { run, pendingBatch } = record
      if (!active(run)) continue
      run.state = 'interrupted'
      run.error = 'Flo restarted during execution. External outcomes may be unknown. Nothing was retried.'
      if (pendingBatch?.tool_calls) {
        const traces = run.steps.at(-1)?.traces ?? []
        record.exchanges.push(pendingBatch)
        for (const call of pendingBatch.tool_calls) {
          const trace = traces.find(t => t.id === call.id)
          const content = trace?.result ?? (trace?.status === 'running' ? run.error : 'Not executed before interruption.')
          record.exchanges.push({role:'tool',tool_call_id:call.id,content})
        }
        delete record.pendingBatch
      }
      for (const trace of run.steps.flatMap(step => step.traces)) {
        if (trace.execution?.state === 'running') trace.execution.state = 'interrupted'
        if (['running','awaiting_approval'].includes(trace.status)) {
          trace.status = 'cancelled'
          delete trace.approval
          trace.result = run.error
        }
      }
    }
    files.save('runs', this.records)
  }
  find(id: string) { return this.records.find(item => item.run.id === id) }
  put(record: RecordOfRun) {
    const next = [record, ...this.records.filter(item => item.run.id !== record.run.id)].slice(0, 40)
    let bytes = 0
    for (let i = 0; i < next.length; i++) {
      bytes += Buffer.byteLength(JSON.stringify(next[i]))
      if (i && bytes > 8_000_000) { next.length = i; break }
    }
    this.files.save('runs', next)
    this.records = next
  }
}
