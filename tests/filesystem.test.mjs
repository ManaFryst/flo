import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { filesystemTools, planFile, snapshot, validateScope } from '../server/filesystem.ts'
import { PublicError } from '../server/persistence.ts'

async function fixture(t) {
  const base = await mkdtemp('/tmp/flo-filesystem-')
  t.after(() => rm(base, {recursive: true, force: true}))
  const home = join(base, 'home')
  const root = join(home, '.flo', 'workspace')
  const state = join(base, 'state')
  const stage = join(base, 'stage')
  await Promise.all([mkdir(root, {recursive: true}), mkdir(state), mkdir(stage, {mode: 0o700})])
  const policy = {home, root, state, scopes: []}
  const signal = new AbortController().signal
  const plan = (name, args) => planFile(policy, name, args, signal)
  const run = async (name, args) => (await plan(name, args)).execute()
  return {base, home, root, state, stage, policy, signal, plan, run}
}

const scope = (path, mode) => ({path, mode, enabled: true})

test('scoped helper rejects bind mounts even on the same device', async t => {
  const {base, root, policy}=await fixture(t)
  const outside=join(base,'outside')
  const child=join(root,'nested')
  await Promise.all([mkdir(outside),mkdir(child)])
  await writeFile(join(outside,'sample'),'fixture')
  const request=JSON.stringify({policy,op:'plan',name:'read_file',args:{path:'nested/sample'}})
  const result=spawnSync('/usr/bin/unshare',['-Urm','--propagation','private','/bin/sh','-c',
    'mount --bind "$1" "$2" || exit 77; exec /usr/bin/python3 -I server/fs-linux.py','fixture',outside,child],
    {input:request,encoding:'utf8'})
  if(result.status===77 || result.error?.code==='ENOENT' || result.stderr.includes('Operation not permitted')) {
    return t.skip('Unprivileged mount namespace unavailable')
  }
  assert.equal(result.status,0)
  assert.deepEqual(JSON.parse(result.stdout),{ok:false,error:'unsafe'})
})

test('rejects binary, oversized, browser and password-store files; paginates long text',async t=>{
  const {root,run,plan}=await fixture(t)
  await writeFile(join(root,'binary'),Buffer.from([0,1,2,255]))
  await writeFile(join(root,'large'),'x'.repeat(262145))
  await writeFile(join(root,'many'),'line\n'.repeat(500))
  for (const path of ['binary','large']) await assert.rejects(run('read_file',{path}),PublicError)
  for (const path of ['.mozilla','cookies.sqlite','.password-store','../outside']) {
    await assert.rejects(plan('file_info',{path}),PublicError)
  }
  assert.equal((await run('read_file',{path:'many'})).truncated,true)
  await assert.rejects(plan('delete_file',{path:'.',recursive:true}),PublicError)
})

test('workspace-relative tools cover paged reads, exact edits, patches, and directory transfers', async t => {
  const {root, run} = await fixture(t)
  assert.equal(new Set(filesystemTools.map(tool => tool.name)).size, 12)
  await run('create_directory', {path: 'documents'})
  await run('write_file', {path: './documents/example.txt', content: 'one\néclair\nthree\n'})
  assert.deepEqual(await run('read_file', {path: 'documents/example.txt', offset: 1, limit: 1}), {
    path: join(root, 'documents/example.txt'), content: 'éclair\n', startLine: 2, totalLines: 3, truncated: true,
  })
  await run('edit_file', {path: 'documents/example.txt', oldText: 'éclair', newText: 'two'})
  await assert.rejects(run('apply_patch', {changes: [
    {path: 'different.txt', action: 'create', content: 'new'},
    {path: 'documents/example.txt', action: 'edit', oldText: 'absent', newText: 'replacement'},
  ]}), /occur exactly once/)
  await assert.rejects(readFile(join(root, 'different.txt')), {code: 'ENOENT'})
  await run('apply_patch', {changes: [
    {path: 'documents/example.txt', action: 'replace', content: 'replacement'},
    {path: 'documents/different.txt', action: 'create', content: 'new'},
  ]})
  await run('copy_file', {source: 'documents', destination: 'backup'})
  assert.equal(await readFile(join(root, 'backup/example.txt'), 'utf8'), 'replacement')
  await run('move_file', {source: 'backup', destination: 'moved'})
  await run('delete_file', {path: 'moved', recursive: true})
  await assert.rejects(readFile(join(root, 'moved/example.txt')), {code: 'ENOENT'})
  const info = await run('file_info', {path: 'documents/example.txt'})
  assert.equal(info.type, 'file')
  assert.equal(info.size, 11)
})

test('scopes deny by default and apply the strictest overlapping restriction', async t => {
  const {base, root, policy, plan, run} = await fixture(t)
  const outside = join(base, 'outside')
  const nested = join(root, 'nested')
  await Promise.all([mkdir(outside), mkdir(nested)])
  const note = join(nested, 'note.txt')
  await writeFile(note, 'synthetic')
  await assert.rejects(plan('file_info', {path: outside}), /denied/)
  policy.scopes.push(scope(outside,'read'))
  const external=join(outside,'example.txt')
  await writeFile(external,'external fixture')
  assert.equal((await (await plan('read_file',{path:external})).execute()).content,'external fixture')
  policy.scopes.push(scope(nested, 'read'), scope(note, 'full'), scope(note, 'ask'))
  const read = await plan('read_file', {path: note})
  assert.deepEqual([read.ask, read.sensitive, read.paths], [true, false, [note]])
  assert.equal((await read.execute()).content, 'synthetic')
  await assert.rejects(plan('write_file', {path: note, content: 'blocked'}), /denied/)
  policy.scopes.push(scope(note, 'deny'))
  await assert.rejects(plan('read_file', {path: note}), /denied/)
  assert.deepEqual((await run('list_directory', {path: 'nested'})).entries, [])
  assert.equal(await validateScope(policy, `${outside}/./`), outside)
  await assert.rejects(validateScope(policy, `${outside}/../outside`), PublicError)
})

test('protected, sensitive, hardlinked, and symlinked paths do not disclose data', async t => {
  const {home, root, state, policy, plan, run} = await fixture(t)
  policy.scopes.push(scope(home, 'full'), scope(state, 'full'))
  await mkdir(join(home, '.ssh'))
  await mkdir(join(home, '.codex'))
  await mkdir(join(home, '.local', 'share', 'yaz'), {recursive: true})
  await writeFile(join(home, '.ssh/id_ed25519'), 'fixture')
  await writeFile(join(root, '.env'), 'SYNTHETIC_SECRET=fixture')
  await writeFile(join(home, '.bashrc'), 'synthetic')
  await mkdir(join(root, '.git'))
  await writeFile(join(root, '.git', 'config'), 'synthetic')
  await writeFile(join(root, 'opaque.txt'), '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture')
  await writeFile(join(root, 'normal.txt'), 'synthetic')
  await link(join(root, 'normal.txt'), join(root, 'hard.txt'))
  await symlink(state, join(root, 'alias'))
  for (const path of [state, '/etc/passwd', '~/.codex', '~/.local/share/yaz', '~/.bashrc', '.git', '~/.ssh/id_ed25519']) {
    await assert.rejects(plan('file_info', {path}), /denied/)
  }
  for (const path of ['normal.txt', 'hard.txt', 'alias']) {
    await assert.rejects(plan('file_info', {path}), /links, mount crossings, and special files/)
  }
  const ssh = await plan('file_info', {path: '~/.ssh'})
  assert.equal(ssh.ask, true)
  assert.equal(ssh.sensitive, true)
  assert.equal((await ssh.execute()).type, 'directory')
  await assert.rejects(plan('read_file', {path: '.env'}), /Only metadata/)
  await assert.rejects(run('read_file', {path: 'opaque.txt'}), /denied/)
  const listed = await run('list_directory', {path: '.', includeHidden: true, recursive: true})
  assert.deepEqual(listed.entries.map(entry => entry.path), [join(root, 'opaque.txt')])
})

test('discovery is bounded, filters relative patterns, and never searches nested asks or sensitive files', async t => {
  const {root, policy, run} = await fixture(t)
  await mkdir(join(root, 'sub'))
  await mkdir(join(root, '.hidden'))
  const unchecked = join(root, 'sub', 'ask.txt')
  for (const path of ['sub/open.txt', 'sub/ask.txt', '.hidden/extra.txt', '.env', 'top.log']) {
    await writeFile(join(root, path), 'first\nsearch marker\nlast\n')
  }
  policy.scopes.push(scope(unchecked, 'ask'))
  const found = await run('glob', {path: '.', pattern: '**/*.txt'})
  assert.deepEqual(found.matches.map(entry => entry.path), [join(root, 'sub/open.txt')])
  const foundHidden = await run('glob', {path: '.', pattern: '**/*.txt', includeHidden: true, offset: 1, limit: 1})
  assert.deepEqual(foundHidden.matches.map(entry => entry.path), [join(root, 'sub/open.txt')])
  assert.deepEqual((await run('grep', {path: '.', pattern: 'search marker', literal: true, filePattern: '**/*.txt'})).matches,
    [{path: join(root, 'sub/open.txt'), line: 2, text: 'search marker'}])
  await assert.rejects(run('grep', {path: '.', pattern: '(['}), /search pattern/)
})

test('plans are one-shot, reject stale targets and parents, and respect the dispatch signal', async t => {
  const {root, plan} = await fixture(t)
  const file = join(root, 'note.txt')
  await writeFile(file, 'old')
  const changed = await plan('write_file', {path: 'note.txt', content: 'model write'})
  await writeFile(file, 'human edit')
  await assert.rejects(changed.execute(), /changed/)
  assert.equal(await readFile(file, 'utf8'), 'human edit')
  await assert.rejects(changed.execute(), /changed/)
  await mkdir(join(root, 'parent'))
  const swapped = await plan('write_file', {path: 'parent/new.txt', content: 'model write'})
  await rename(join(root, 'parent'), join(root, 'original-parent'))
  await mkdir(join(root, 'parent'))
  await assert.rejects(swapped.execute(), /changed/)
  const cancelled = await plan('write_file', {path: 'cancelled', content: 'model write'})
  await assert.rejects(cancelled.execute(AbortSignal.abort()), /cancelled/)
  await assert.rejects(readFile(join(root, 'cancelled')), {code: 'ENOENT'})
})

test('snapshot excludes unapproved and special files, allows explicit ask grants, and validates writeback', async t => {
  const {root, stage, policy, signal} = await fixture(t)
  await mkdir(join(root, 'project'))
  const source = join(root, 'project')
  for (const path of ['in.txt', 'remove.txt', 'ask.txt', '.env', 'deny.txt']) {
    await writeFile(join(source, path), 'before')
  }
  await symlink('in.txt', join(source, 'link'))
  policy.scopes.push(scope(join(source, 'ask.txt'), 'ask'), scope(join(source, 'deny.txt'), 'deny'))
  const commit = await snapshot(policy, source, stage, signal, [join(source, 'ask.txt')])
  assert.equal(await readFile(join(stage, 'ask.txt'), 'utf8'), 'before')
  for (const path of ['.env', 'deny.txt', 'link']) {
    await assert.rejects(readFile(join(stage, path)), {code: 'ENOENT'})
  }
  await writeFile(join(stage, 'in.txt'), 'after')
  await rm(join(stage, 'remove.txt'))
  await mkdir(join(stage, 'new'))
  await writeFile(join(stage, 'new/extra.txt'), 'new content')
  await commit()
  assert.equal(await readFile(join(source, 'in.txt'), 'utf8'), 'after')
  assert.equal(await readFile(join(source, 'new/extra.txt'), 'utf8'), 'new content')
  assert.equal(await readFile(join(source, '.env'), 'utf8'), 'before')
  await assert.rejects(readFile(join(source, 'remove.txt')), {code: 'ENOENT'})
  await assert.rejects(commit(), /changed/)
})

test('snapshot rejects protected staged paths, host staleness, and changes under read-only scope', async t => {
  const {base, root, stage, policy, signal} = await fixture(t)
  const file = join(root, 'file')
  await writeFile(file, 'before')
  const protectedCommit = await snapshot(policy, '.', stage, signal)
  await writeFile(join(stage, 'file'), 'staged')
  await symlink('file', join(stage, 'bad'))
  await assert.rejects(protectedCommit(), /links, mount crossings, and special files/)
  assert.equal(await readFile(file, 'utf8'), 'before')
  const staleStage = await mkdtemp(join(base, 'stale-stage-'))
  const staleCommit = await snapshot(policy, root, staleStage, signal)
  await writeFile(file, 'another writer')
  await assert.rejects(staleCommit(), /changed/)
  policy.scopes.push(scope(file, 'read'))
  const mixedStage = await mkdtemp(join(base, 'mixed-stage-'))
  await assert.rejects(snapshot(policy, root, mixedStage, signal), /read-only/)
  policy.scopes.push(scope(root, 'read'))
  const readStage = await mkdtemp(join(base, 'read-stage-'))
  const readCommit = await snapshot(policy, root, readStage, signal)
  assert.equal(await readFile(join(readStage, 'file'), 'utf8'), 'another writer')
  await writeFile(join(readStage, 'file'), 'unexpected staged edit')
  await assert.rejects(readCommit(), /denied/)
  assert.equal(await readFile(file, 'utf8'), 'another writer')
})
