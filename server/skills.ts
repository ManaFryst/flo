import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'
import type { Files } from './persistence.ts'
import { check } from './persistence.ts'
import { scrub as standardScrub } from './redact.ts'
import type { SkillItem, SkillReview } from '../src/skillTypes.ts'

type Entry = {path: string; text: string}
type Tree = {files: Entry[]; hash: string; description: string}
type State = {hash: string; localData: boolean; disabled: boolean; files: Entry[]; revision?: string}
type Draft = {base: string | null; baseApproval: string | null; localData: boolean; files: Entry[]}
type Snapshot = {item: SkillItem; tree?: Tree; state?: State; draft?: Draft; previous?: Entry[]}

const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const component = /^[A-Za-z0-9._-]{1,128}$/
const fileLimit = 64 * 1024
const treeLimit = 1024 * 1024
const entriesLimit = 128
const skillsLimit = 256
const draftsLimit = 32
const draftsBytes = 4 * 1024 * 1024
const utf8 = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true})
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const validName = (name: unknown): name is string => typeof name === 'string' && name.length <= 64 && slug.test(name)
const proc = (fd: number, name = '') => `/proc/self/fd/${fd}${name ? '/' + name : ''}`
function scrub(value: string, secrets: string[]) {
  let result = value
  for (const secret of [...secrets].filter(Boolean).sort((a,b) => b.length - a.length)) {
    result = result.replaceAll(secret, '[redacted]')
  }
  return standardScrub(result, [])
}
function mountId(fd: number) {
  const match = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))
  check(match, 'Cannot verify skill mount.')
  return match[1]
}

function openDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const stat = fstatSync(fd)
  if (!stat.isDirectory()) { closeSync(fd); throw new Error('Invalid directory') }
  return fd
}

function boundedNames(path: string, limit: number) {
  const dir = opendirSync(path)
  const names: string[] = []
  try {
    for (;;) {
      const entry = dir.readSync()
      if (!entry) break
      check(names.length < limit, 'Too many entries.')
      names.push(entry.name)
    }
  } finally { dir.closeSync() }
  return names
}

function safeRead(path: string, limit: number, mount: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd)
    check(mountId(fd) === mount, 'Skill crosses a mount.')
    check(before.isFile() && before.nlink === 1 && before.size <= limit, 'Unsafe skill file.')
    const buffer = Buffer.alloc(Math.min(before.size, limit) + 1)
    let size = 0
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, size)
      if (!count) break
      size += count
    }
    const bytes = buffer.subarray(0, size)
    const after = fstatSync(fd)
    check(bytes.length === before.size && bytes.length <= limit && before.size === after.size && before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs && before.ino === after.ino && after.nlink === 1, 'Skill changed while reading.')
    return bytes
  } finally { closeSync(fd) }
}

function validatePath(path: string) {
  const parts = path.split('/')
  check(path.length <= 512 && parts.length <= 12 && parts.every(p => component.test(p) && p !== '.' && p !== '..'),
    'Invalid skill file path.')
}

function treeFromFiles(files: Entry[]): Tree {
  check(files.length > 0 && files.length <= entriesLimit, 'Invalid skill files.')
  let total = 0
  const sorted = [...files].sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const seen = new Set<string>()
  const digest = createHash('sha256')
  for (const file of sorted) {
    validatePath(file.path)
    check(typeof file.text === 'string' && !seen.has(file.path), 'Invalid skill file.')
    seen.add(file.path)
    const bytes = Buffer.from(file.text, 'utf8')
    check(bytes.length <= fileLimit && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(file.text) &&
      bytes.toString('utf8') === file.text, 'Skill file is too large or not text.')
    total += bytes.length
    check(total <= treeLimit, 'Skill is too large.')
    digest.update(`${Buffer.byteLength(file.path)}:${file.path}:${bytes.length}:`).update(bytes)
  }
  const main = sorted.find(f => f.path === 'SKILL.md')
  check(main, 'SKILL.md is required.')
  const match = /^---\r?\nname: ([a-z0-9-]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/.exec(main.text)
  check(match && validName(match[1]) && match[2].length <= 512 && match[2].trim() === match[2], 'Invalid skill frontmatter.')
  const dirs = new Set<string>()
  for (const file of sorted) {
    const parts = file.path.split('/')
    for (let i = 1; i < parts.length; i++) {
      const path = parts.slice(0, i).join('/')
      check(!seen.has(path), 'File and directory paths conflict.')
      dirs.add(path)
    }
  }
  check(sorted.length + dirs.size <= entriesLimit, 'Skill has too many entries.')
  check(main.text.slice(match[0].length).trim().length > 0, 'Skill body is empty.')
  return {files:sorted, hash:digest.digest('hex'), description:match[2]}
}

function readTree(root: string, expected: string, mount: string): Tree {
  const files: Entry[] = []
  let visited = 0
  let total = 0
  const walk = (fd: number, prefix: string) => {
    const names = boundedNames(proc(fd), entriesLimit).sort()
    check(!prefix || names.length > 0, 'Empty skill directories are unsupported.')
    for (const name of names) {
      check(++visited <= entriesLimit, 'Skill has too many entries.')
      const path = prefix ? `${prefix}/${name}` : name
      validatePath(path)
      const target = proc(fd, name)
      const info = lstatSync(target)
      if (info.isDirectory()) {
        const child = openDirectory(target)
        try {
          const opened = fstatSync(child)
          check(opened.dev === info.dev && opened.ino === info.ino && mountId(child) === mount, 'Skill changed or crosses a mount.')
          walk(child, path)
        } finally { closeSync(child) }
      } else {
        check(info.isFile() && info.nlink === 1, 'Unsafe skill file.')
        const bytes = safeRead(target, fileLimit, mount)
        total += bytes.length
        check(total <= treeLimit, 'Skill is too large.')
        files.push({path, text:utf8.decode(bytes)})
      }
    }
  }
  const fd = openDirectory(root)
  try { check(mountId(fd) === mount, 'Skill crosses a mount.'); walk(fd, '') } finally { closeSync(fd) }
  const tree = treeFromFiles(files)
  check(tree.files.find(f => f.path === 'SKILL.md')!.text.startsWith(`---\nname: ${expected}\n`) ||
    tree.files.find(f => f.path === 'SKILL.md')!.text.startsWith(`---\r\nname: ${expected}\r\n`), 'Skill name mismatch.')
  return tree
}

function unchangedByScrub(files: Entry[], secrets: string[]) {
  return files.every(file => scrub(file.path, secrets) === file.path && scrub(file.text, secrets) === file.text)
}

function safeDir(path: string, privateDir = true) {
  try { mkdirSync(path, {mode:0o700}) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const info = lstatSync(path)
  check(info.isDirectory() && !(info.mode & (privateDir ? 0o077 : 0o022)), 'Unsafe skill storage.')
}

export class Skills {
  private root = ''
  private rootMount = ''
  private pinned: {fd:number; path:string; privateDir:boolean}[] = []
  private dirs: Record<string, string> = {}
  private currentSecrets: () => string[]

  constructor(files: Files, currentSecrets: () => string[] = () => []) {
    this.currentSecrets = currentSecrets
    try {
      const dataFd = openDirectory(files.directory)
      this.pinned.push({fd:dataFd, path:files.directory, privateDir:true})
      this.rootMount = mountId(dataFd)
      const pin = (parent: number, name: string, privateDir = true) => {
        const path = proc(parent, name)
        safeDir(path, privateDir)
        const fd = openDirectory(path)
        this.pinned.push({fd, path, privateDir})
        check(mountId(fd) === this.rootMount, 'Skill storage crosses a mount.')
        return fd
      }
      const rootFd = pin(dataFd, 'skills', false)
      this.root = proc(rootFd)
      const stateFd = pin(dataFd, 'skills-private')
      for (const name of ['state', 'drafts', 'staging', 'locks']) this.dirs[name] = proc(pin(stateFd, name))
      this.verify()
    } catch (error) { this.close(); throw error }
  }

  close(): void {
    for (const pin of this.pinned.splice(0).reverse()) closeSync(pin.fd)
  }
  private verify() {
    check(this.pinned.length > 0, 'Skill store is closed.')
    for (const pin of this.pinned) {
      const info = lstatSync(pin.path)
      const opened = fstatSync(pin.fd)
      check(info.isDirectory() && info.dev === opened.dev && info.ino === opened.ino &&
        !(info.mode & (pin.privateDir ? 0o077 : 0o022)) && mountId(pin.fd) === this.rootMount, 'Skill storage changed.')
      const current = openDirectory(pin.path)
      try {
        const now = fstatSync(current)
        check(now.dev === opened.dev && now.ino === opened.ino && mountId(current) === this.rootMount, 'Skill storage changed.')
      } finally { closeSync(current) }
    }
  }
  private path(kind: 'state'|'drafts', name: string) { return join(this.dirs[kind], name + '.json') }
  private get<T>(kind: 'state'|'drafts', name: string): T | undefined {
    try { return JSON.parse(safeRead(this.path(kind, name), draftsBytes, this.rootMount).toString('utf8')) as T }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  }
  private put(kind: 'state'|'drafts', name: string, value: unknown) {
    const target = this.path(kind, name)
    const temp = join(this.dirs[kind], `.${randomUUID()}`)
    const fd = openSync(temp, 'wx', 0o600)
    try {
      writeFileSync(fd, JSON.stringify(value), {flush:true})
      renameSync(temp, target)
    } finally {
      try {
        const current = lstatSync(temp, {throwIfNoEntry:false})
        const opened = fstatSync(fd)
        if (current && current.isFile() && current.dev === opened.dev && current.ino === opened.ino && current.nlink === 1) unlinkSync(temp)
      } finally { closeSync(fd) }
    }
  }
  private remove(kind: 'state'|'drafts', name: string) {
    const path = this.path(kind, name)
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = fstatSync(fd), current = lstatSync(path)
        check(info.isFile() && info.nlink === 1 && current.isFile() && current.nlink === 1 &&
          info.ino === current.ino && info.dev === current.dev && mountId(fd) === this.rootMount, 'Private record changed.')
        unlinkSync(path)
      } finally { closeSync(fd) }
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  private names() { return boundedNames(this.root, skillsLimit) }
  private withLock<T>(name: string, fn: () => T): T {
    const path = join(this.dirs.locks, name)
    let fd: number
    try { fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600) }
    catch { throw new Error('Skill is busy or requires recovery.') }
    try { return fn() } finally {
      try {
        const expected = fstatSync(fd)
        const actual = lstatSync(path)
        check(expected.isFile() && expected.nlink === 1 && expected.ino === actual.ino && expected.dev === actual.dev &&
          actual.isFile() && actual.nlink === 1 && mountId(fd) === this.rootMount, 'Skill lock changed.')
        unlinkSync(path)
      } finally { closeSync(fd) }
    }
  }

  private snapshot(name: string, draftOnly = false, secrets = this.currentSecrets()): Snapshot {
    check(Array.isArray(secrets) && secrets.every(secret => typeof secret === 'string'), 'Secrets unavailable.')
    const invalid = (): Snapshot => ({item:{name:scrub(name, secrets), description:'', hash:hash('invalid'), status:'invalid', localData:true}})
    try {
      if (draftOnly) {
        const draft = this.get<Draft>('drafts', name)
        check(draft && (draft.base === null || typeof draft.base === 'string') &&
          (draft.baseApproval === null || typeof draft.baseApproval === 'string') && typeof draft.localData === 'boolean', 'Invalid draft.')
        const proposed = treeFromFiles(draft.files)
        check(proposed.files.find(file => file.path === 'SKILL.md')!.text.startsWith(`---\nname: ${name}\n`) &&
          scrub(name, secrets) === name && unchangedByScrub(draft.files, secrets), 'Invalid draft.')
        const installed = this.snapshot(name, false, secrets)
        const stale = draft.base === null
          ? !!lstatSync(join(this.root, name), {throwIfNoEntry:false}) || !!this.get<State>('state', name)
          : installed.item.status !== 'approved' || installed.tree?.hash !== draft.base || installed.item.hash !== draft.baseApproval
        const token = hash(JSON.stringify(['draft', name, draft.base, draft.baseApproval, proposed.hash,
          draft.localData, installed.item.hash, installed.item.status, stale]))
        return {item:{name, description:proposed.description, hash:token, status:'draft', localData:draft.localData, ...(stale ? {stale:true} : {})},
          tree:proposed, draft, previous:installed.tree?.files}
      }
      const state = this.get<State>('state', name)
      if (state) {
        check(typeof state.hash === 'string' && typeof state.localData === 'boolean' && typeof state.disabled === 'boolean', 'Invalid state.')
        check(state.revision === undefined || typeof state.revision === 'string', 'Invalid state.')
        check(treeFromFiles(state.files).hash === state.hash, 'Invalid state.')
      }
      let tree: Tree | undefined
      try { tree = readTree(join(this.root, name), name, this.rootMount) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      check(scrub(name, secrets) === name, 'Skill contains sensitive content.')
      if (tree) check(unchangedByScrub(tree.files, secrets), 'Skill contains sensitive content.')
      if (state) check(unchangedByScrub(state.files, secrets), 'Skill contains sensitive content.')
      check(tree, 'Skill is missing.')
      const status = state?.hash === tree.hash ? (state.disabled ? 'disabled' : 'approved') : 'pending'
      const localData = status === 'pending' ? true : state!.localData
      return {item:{name, description:tree.description, hash:hash(JSON.stringify([status, name, tree.hash, state?.hash ?? null, localData, state?.revision ?? null])),
        status, localData}, tree, state,
        previous:state && state.hash !== tree.hash ? state.files : undefined}
    } catch { return invalid() }
  }

  list(): SkillItem[] {
    this.verify()
    const secrets = this.currentSecrets()
    const result: SkillItem[] = []
    for (const name of this.names().sort()) if (validName(name)) result.push(this.snapshot(name, false, secrets).item)
    for (const file of boundedNames(this.dirs.drafts, skillsLimit)) {
      if (file.endsWith('.json') && validName(file.slice(0,-5))) result.push(this.snapshot(file.slice(0,-5), true, secrets).item)
    }
    return result
  }

  view(input: Record<string, unknown>): SkillReview {
    this.verify()
    check(validName(input.name), 'Invalid skill name.')
    const snapshot = this.snapshot(input.name, input.status === 'draft')
    check(snapshot.item.status !== 'invalid' && input.hash === snapshot.item.hash && input.status === snapshot.item.status, 'Skill changed; review again.')
    return {...snapshot.item, files:snapshot.tree!.files, ...(snapshot.previous ? {previous:snapshot.previous} : {})}
  }

  change(input: Record<string, unknown>): void {
    this.verify()
    check(validName(input.name), 'Invalid skill name.')
    const name = input.name
    this.withLock('__drafts__', () => this.withLock(name, () => {
      const snap = this.snapshot(name, input.status === 'draft')
      check(snap.item.status !== 'invalid' && input.hash === snap.item.hash && input.status === snap.item.status, 'Skill changed; review again.')
      check(['approve','reject','disable','delete'].includes(String(input.action)), 'Invalid action.')
      if (input.action === 'reject') {
        if (snap.draft) this.remove('drafts', name)
        else {
          check(snap.item.status === 'pending', 'Nothing to reject.')
          this.put('state', name, {hash:snap.tree!.hash, files:snap.tree!.files, localData:snap.item.localData, disabled:true, revision:randomUUID()} satisfies State)
        }
      } else if (input.action === 'disable') {
        check(snap.item.status === 'approved', 'Skill is not active.')
        this.put('state', name, {...snap.state!, disabled:true, revision:randomUUID()})
      } else if (input.action === 'delete') {
        if (snap.draft) { this.remove('drafts', name); return }
        const original = join(this.root, name)
        const staged = join(this.dirs.staging, randomUUID())
        renameSync(original, staged)
        try {
          check(readTree(staged, name, this.rootMount).hash === snap.tree!.hash, 'Skill changed during deletion.')
        } catch (error) {
          if (!lstatSync(original, {throwIfNoEntry:false})) renameSync(staged, original)
          throw error
        }
        try { this.remove('state', name) }
        catch (error) {
          if (!lstatSync(original, {throwIfNoEntry:false})) renameSync(staged, original)
          throw error
        }
        this.removeTree(staged, name, snap.tree!)
      } else {
        check(['pending','disabled','draft'].includes(snap.item.status), 'Skill is already approved.')
        check(!snap.item.stale, 'Draft is stale.')
        if (snap.draft?.base === null) check(this.names().length < skillsLimit, 'Too many skills.')
        if (snap.draft) this.install(name, snap.draft, snap.tree!)
        else this.put('state', name, {hash:snap.tree!.hash, files:snap.tree!.files, localData:snap.item.localData, disabled:false, revision:randomUUID()} satisfies State)
      }
    }))
  }

  private removeTree(path: string, name: string, tree: Tree) {
    check(readTree(path, name, this.rootMount).hash === tree.hash, 'Staged skill changed.')
    const expected = new Map(tree.files.map(file => [file.path, file.text]))
    const directories = new Set<string>()
    for (const file of tree.files) {
      const parts = file.path.split('/')
      for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'))
    }
    const root = openDirectory(path)
    const walk = (fd: number, prefix: string) => {
      for (const entry of boundedNames(proc(fd), entriesLimit)) {
        const relative = prefix ? `${prefix}/${entry}` : entry
        const target = proc(fd, entry)
        const stat = lstatSync(target)
        if (stat.isDirectory()) {
          check(directories.has(relative), 'Unexpected staged directory.')
          const child = openDirectory(target)
          try {
            check(mountId(child) === this.rootMount && fstatSync(child).ino === stat.ino && fstatSync(child).dev === stat.dev,
              'Staged directory changed.')
            walk(child, relative)
            const now = lstatSync(target)
            check(now.ino === stat.ino && now.dev === stat.dev, 'Staged directory changed.')
            rmdirSync(target)
            directories.delete(relative)
          } finally { closeSync(child) }
        } else {
          const text = expected.get(relative)
          check(text !== undefined && safeRead(target, fileLimit, this.rootMount).equals(Buffer.from(text)), 'Staged file changed.')
          const now = lstatSync(target)
          check(now.isFile() && now.nlink === 1 && now.ino === stat.ino && now.dev === stat.dev, 'Staged file changed.')
          unlinkSync(target)
          expected.delete(relative)
        }
      }
    }
    try {
      walk(root, '')
      check(expected.size === 0 && directories.size === 0, 'Staged skill changed.')
      const now = lstatSync(path), opened = fstatSync(root)
      check(now.isDirectory() && now.ino === opened.ino && now.dev === opened.dev, 'Staged skill changed.')
      rmdirSync(path)
    } finally { closeSync(root) }
  }

  private install(name: string, draft: Draft, tree: Tree) {
    const path = join(this.root, name)
    const staged = join(this.dirs.staging, randomUUID())
    const backup = join(this.dirs.staging, randomUUID())
    mkdirSync(staged, {mode:0o700})
    const fds = new Map<string, number>()
    fds.set('', openDirectory(staged))
    const createdFiles: {parent: number; name: string; dev: number; ino: number; text: string}[] = []
    const createdDirs: {parent: number; name: string; dev: number; ino: number}[] = []
    try {
      for (const file of tree.files) {
        const parts = file.path.split('/')
        let parent = ''
        for (const part of parts.slice(0,-1)) {
          const next = parent ? `${parent}/${part}` : part
          if (!fds.has(next)) {
            const childPath = proc(fds.get(parent)!, part)
            mkdirSync(childPath, {mode:0o700})
            const fd = openDirectory(childPath)
            fds.set(next, fd)
            const info = fstatSync(fd)
            createdDirs.push({parent:fds.get(parent)!, name:part, dev:info.dev, ino:info.ino})
            check(mountId(fd) === this.rootMount, 'Skill crosses a mount.')
          }
          parent = next
        }
        const parentFd = fds.get(parent)!, fileName = parts.at(-1)!
        const fd = openSync(proc(parentFd, fileName), 'wx', 0o600)
        try {
          const info = fstatSync(fd)
          createdFiles.push({parent:parentFd, name:fileName, dev:info.dev, ino:info.ino, text:file.text})
          writeFileSync(fd, file.text, {flush:true})
        } finally { closeSync(fd) }
      }
    } catch (error) {
      // Only remove entries created here whose identity and bytes still match.
      try {
        for (const file of createdFiles.reverse()) {
          const target = proc(file.parent, file.name), info = lstatSync(target)
          const bytes = safeRead(target, fileLimit, this.rootMount)
          const full = Buffer.from(file.text)
          check(info.isFile() && info.dev === file.dev && info.ino === file.ino &&
            full.subarray(0, bytes.length).equals(bytes), 'Staged file changed.')
          unlinkSync(target)
        }
        for (const dir of createdDirs.reverse()) {
          const target = proc(dir.parent, dir.name), info = lstatSync(target)
          check(info.isDirectory() && info.dev === dir.dev && info.ino === dir.ino, 'Staged directory changed.')
          rmdirSync(target)
        }
        const info = lstatSync(staged), opened = fstatSync(fds.get('')!)
        check(info.isDirectory() && info.dev === opened.dev && info.ino === opened.ino, 'Staged skill changed.')
        rmdirSync(staged)
      } catch { /* leave changed entries for recovery */ }
      throw error
    } finally { for (const fd of fds.values()) closeSync(fd) }
    check(readTree(staged, name, this.rootMount).hash === tree.hash, 'Staged skill changed.')
    let previous: Tree | undefined
    let moved = false
    let installed = false
    let placeholder: {dev:number; ino:number} | undefined
    try {
      if (draft.base !== null) {
        previous = readTree(path, name, this.rootMount)
        check(previous.hash === draft.base, 'Skill changed; review again.')
        renameSync(path, backup)
        moved = true
        check(readTree(backup, name, this.rootMount).hash === draft.base, 'Skill changed during replacement.')
      }
      mkdirSync(path, {mode:0o700})
      const info = lstatSync(path)
      placeholder = {dev:info.dev, ino:info.ino}
      renameSync(staged, path)
      placeholder = undefined
      installed = true
      check(readTree(path, name, this.rootMount).hash === tree.hash, 'Installed skill changed.')
      this.put('state', name, {hash:tree.hash, files:tree.files, localData:draft.localData, disabled:false, revision:randomUUID()} satisfies State)
    } catch (error) {
      if (installed) {
        try { renameSync(path, staged); installed = false } catch { /* leave inactive for recovery */ }
      } else if (placeholder) {
        try {
          const info = lstatSync(path)
          if (info.dev === placeholder.dev && info.ino === placeholder.ino && info.isDirectory()) rmdirSync(path)
        } catch { /* a changed entry is not removed */ }
      }
      if (moved && !lstatSync(path, {throwIfNoEntry:false})) {
        try { renameSync(backup, path); moved = false } catch { /* leave recovery files */ }
      }
      if (!installed && lstatSync(staged, {throwIfNoEntry:false})) {
        try { this.removeTree(staged, name, tree) } catch { /* leave recovery files */ }
      }
      throw error
    }
    this.remove('drafts', name)
    if (moved && previous) this.removeTree(backup, name, previous)
  }

  private active(name: string): Snapshot | undefined {
    const snap = this.snapshot(name)
    if (snap.item.status === 'approved') return snap
    return undefined
  }

  catalog(secrets: string[]) {
    this.verify()
    const known = this.currentSecrets()
    return this.names().sort().flatMap(name => {
      if (!validName(name)) return []
      const active = this.snapshot(name, false, known)
      if (active.item.status !== 'approved') return []
      return [{name:scrub(name, secrets), description:scrub(active.item.description, secrets),
        hash:active.item.hash, localData:active.item.localData}]
    })
  }

  load(name: string, path: string | undefined, secrets: string[]) {
    this.verify()
    check(validName(name), 'Invalid skill name.')
    const snap = this.active(name)
    check(snap, 'Skill is not active.')
    const requested = path ?? 'SKILL.md'
    check(typeof requested === 'string', 'Invalid skill path.')
    validatePath(requested)
    const file = snap.tree!.files.find(item => item.path === requested)
    check(file, 'Skill file not found.')
    return {name:scrub(name, secrets), path:scrub(requested, secrets), text:scrub(file.text, secrets),
      hash:snap.item.hash, localData:snap.item.localData}
  }

  draft(args: Record<string, unknown>, localData: boolean, secrets: string[]): void {
    this.verify()
    check(validName(args.name) && typeof args.description === 'string' && args.description.trim() === args.description &&
      args.description.length > 0 && args.description.length <= 512 && !/[\r\n]/.test(args.description) &&
      typeof args.instructions === 'string' && typeof localData === 'boolean', 'Invalid skill draft.')
    const name = args.name
    const allSecrets = [...secrets, ...this.currentSecrets()]
    check(scrub(name, allSecrets) === name, 'Invalid skill name.')
    const description = scrub(args.description, allSecrets)
    const instructions = scrub(args.instructions, allSecrets)
    const files: Entry[] = [{path:'SKILL.md', text:`---\nname: ${name}\ndescription: ${description}\n---\n${instructions}`}]
    check(args.references === undefined || Array.isArray(args.references), 'Invalid references.')
    for (const reference of (args.references ?? []) as unknown[]) {
      check(reference && typeof reference === 'object', 'Invalid reference.')
      const entry = reference as Record<string, unknown>
      check(typeof entry.path === 'string' && typeof entry.text === 'string', 'Invalid reference.')
      check(scrub(entry.path, allSecrets) === entry.path && entry.path !== 'SKILL.md', 'Invalid reference path.')
      files.push({path:entry.path, text:scrub(entry.text, allSecrets)})
    }
    treeFromFiles(files)
    this.withLock('__drafts__', () => this.withLock(name, () => {
      const existing = this.snapshot(name)
      const absent = !lstatSync(join(this.root, name), {throwIfNoEntry:false}) &&
        !this.get<Draft>('drafts', name) && !this.get<State>('state', name)
      check(!this.get<Draft>('drafts', name) && (absent || existing.item.status === 'approved'), 'Only new or active skills without a draft can be drafted.')
      const names = boundedNames(this.dirs.drafts, skillsLimit).filter(n => n.endsWith('.json'))
      check(names.length < draftsLimit, 'Too many pending drafts.')
      if (absent) check(this.names().length < skillsLimit, 'Too many skills.')
      const next: Draft = {base:absent ? null : existing.tree!.hash, baseApproval:absent ? null : existing.item.hash,
        localData:localData || (!absent && existing.item.localData), files}
      let bytes = Buffer.byteLength(JSON.stringify(next))
      for (const entry of names) bytes += safeRead(join(this.dirs.drafts, entry), draftsBytes, this.rootMount).length
      check(bytes <= draftsBytes, 'Pending drafts are too large.')
      check(unchangedByScrub(files, this.currentSecrets()), 'Draft contains sensitive content.')
      this.put('drafts', name, next)
    }))
  }
}
