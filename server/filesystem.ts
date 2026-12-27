import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PublicError, check } from './persistence.ts'
import type { ToolSpec } from './registry.ts'

export type Scope = {path: string; mode: 'full' | 'read' | 'ask' | 'deny'; enabled: boolean; name?: string}
export type Policy = {home: string; root: string; state: string; scopes: Scope[]; workspaceOnly?:boolean}

const path = {type: 'string', minLength: 1, maxLength: 2048}
const text = {type: 'string', maxLength: 262144}
const pattern = {type: 'string', minLength: 1, maxLength: 256}
const flag = {type: 'boolean'}
const offset = {type: 'integer', minimum: 0, maximum: 262144}
const limit = {type: 'integer', minimum: 1, maximum: 256}
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({type: 'object', properties, required, additionalProperties: false})
const spec = (name: string, description: string, properties: Record<string, unknown>, required?: string[]): ToolSpec =>
  ({name, description, inputSchema: object(properties, required)})

export const filesystemTools: ToolSpec[] = [
  spec('read_file', 'Read UTF-8 text. Offset counts lines from zero; returned line numbers start at one.', {path, offset, limit}, ['path']),
  spec('write_file', 'Create or replace a UTF-8 file. Set overwrite to false to require a new file.', {path, content: text, overwrite: flag}, ['path', 'content']),
  spec('edit_file', 'Replace exactly one matching occurrence of oldText with newText.', {path, oldText: {...text, minLength: 1}, newText: text}),
  spec('apply_patch', 'Apply structured create, edit, replace, or delete operations to distinct files. All entries are checked before any change.', {
    changes: {type: 'array', minItems: 1, maxItems: 16, items: {
      oneOf: [
        object({path, action: {enum: ['create', 'replace']}, content: text}),
        object({path, action: {const: 'edit'}, oldText: {...text, minLength: 1}, newText: text}),
        object({path, action: {const: 'delete'}}),
      ],
    }},
  }),
  spec('list_directory', 'List accessible directory entries, optionally recursively. Hidden paths are excluded unless requested.',
    {path, recursive: flag, includeHidden: flag, pattern, offset, limit}, ['path']),
  spec('glob', 'Find accessible paths using a relative glob, including ** as a full component for recursive matching.',
    {path, pattern, includeHidden: flag, offset, limit}, ['path', 'pattern']),
  spec('grep', 'Find matching lines in accessible UTF-8 files, using a regular expression or literal string. filePattern filters relative paths.',
    {path, pattern, literal: flag, filePattern: pattern, includeHidden: flag, offset, limit}, ['path', 'pattern']),
  spec('file_info', 'Get metadata for a file or directory.', {path}),
  spec('create_directory', 'Create one directory. Its parent must already exist.', {path}),
  spec('move_file', 'Move a file or directory to a new destination; no overwrite.', {source: path, destination: path}),
  spec('copy_file', 'Copy a file or directory to a new destination; no overwrite.', {source: path, destination: path}),
  spec('delete_file', 'Delete a file or empty directory. A nonempty directory requires recursive: true.', {path, recursive: flag}, ['path']),
]

const helper = fileURLToPath(new URL('./fs-linux.py', import.meta.url))
const maxWireBytes = 8 * 1024 * 1024
const helperErrors = {
  invalid: 'Invalid filesystem path or arguments.',
  denied: 'Filesystem access is denied.',
  sensitive: 'Only metadata is available for sensitive paths.',
  missing: 'A required file or directory does not exist.',
  conflict: 'A filesystem path changed or already exists. Replan the operation.',
  unsafe: 'Filesystem links, mount crossings, and special files are not supported.',
  limit: 'The filesystem operation exceeded its safety bounds.',
  text: 'The file is not supported UTF-8 text.',
  match: 'The edit text must occur exactly once.',
  pattern: 'The search pattern is invalid or grep is unavailable.',
  mixed: 'The snapshot contains incompatible read-only scope restrictions.',
  stage: 'The execution snapshot or its changes could not be validated.',
  failed: 'The filesystem operation failed.',
} as const

function invoke<T>(request: Record<string, unknown>, signal: AbortSignal): Promise<T> {
  check(process.platform === 'linux', 'Native filesystem tools require Linux.')
  check(!signal.aborted, 'The filesystem operation was cancelled.')
  const dataOverrides = [process.env.FLO_DATA_DIR, process.env.YAZ_DATA_DIR]
    .filter((value): value is string => Boolean(value)).map(value => resolve(value))
  const body = JSON.stringify({...request, dataOverrides})
  check(Buffer.byteLength(body) <= maxWireBytes, helperErrors.limit)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)])

  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/python3', ['-I', helper], {
      signal: deadline, stdio: ['pipe', 'pipe', 'ignore'], env: {LANG: 'C.UTF-8'},
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let failed = false
    child.on('error', () => { failed = true })
    child.stdin.on('error', () => { failed = true })
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > maxWireBytes) child.kill()
      else chunks.push(chunk)
    })
    child.on('close', code => {
      if (deadline.aborted || bytes > maxWireBytes || failed || code !== 0) {
        reject(new PublicError(signal.aborted ? 'The filesystem operation was cancelled.' :
          deadline.aborted || bytes > maxWireBytes ? helperErrors.limit : helperErrors.failed))
        return
      }
      try {
        const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (reply.ok === true) resolve(reply.result as T)
        else reject(new PublicError(Object.hasOwn(helperErrors, reply.error) ?
          helperErrors[reply.error as keyof typeof helperErrors] : helperErrors.failed))
      } catch {
        reject(new PublicError(helperErrors.failed))
      }
    })
    child.stdin.end(body)
  })
}

export async function validateScope(policy: Policy, path: string): Promise<string> {
  return invoke({op: 'scope', policy, path}, new AbortController().signal)
}

export async function planFile(policy: Policy, name: string, args: Record<string, unknown>, signal: AbortSignal):
Promise<{ask: boolean; sensitive: boolean; paths: string[]; execute: (signal?: AbortSignal) => Promise<unknown>}> {
  const request = {policy: structuredClone(policy), name, args: structuredClone(args)}
  const plan = await invoke<{ask: boolean; sensitive: boolean; paths: string[]; token: string}>(
    {...request, op: 'plan'}, signal)
  let used = false
  return {
    ask: plan.ask, sensitive: plan.sensitive, paths: plan.paths,
    execute: async dispatchSignal => {
      check(!used, helperErrors.conflict)
      used = true
      return invoke({...request, op: 'execute', token: plan.token},
        dispatchSignal ? AbortSignal.any([signal, dispatchSignal]) : signal)
    },
  }
}

export async function snapshot(policy: Policy, source: string, stage: string, signal: AbortSignal, extra: string[] = []):
Promise<() => Promise<void>> {
  const request = {policy: structuredClone(policy), source, stage, extra: [...extra]}
  const manifest = await invoke<unknown>({...request, op: 'snapshot'}, signal)
  let used = false
  return async () => {
    check(!used, helperErrors.conflict)
    used = true
    await invoke({...request, op: 'commit', manifest}, signal)
  }
}
