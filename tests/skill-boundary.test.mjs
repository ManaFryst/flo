import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { planFile, snapshot } from '../server/filesystem.ts'
import { Commands } from '../server/commands.ts'
import { startSandbox } from '../server/sandbox.ts'

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'flo-skill-boundary-'))
  t.after(() => rm(base, {recursive: true, force: true}))
  const home = join(base, 'home')
  const root = join(home, '.flo', 'workspace')
  const tree = join(base, 'shared')
  const state = join(tree, 'state')
  const stage = join(base, 'stage')
  const skill = join(state, 'skills', 'example', 'SKILL.md')
  const draft = join(state, 'skills-private', 'drafts', 'pending.json')
  const approval = join(state, 'skills-private', 'state', 'pending.json')
  await Promise.all([
    mkdir(root, {recursive: true}),
    mkdir(join(state, 'skills', 'example'), {recursive: true}),
    mkdir(join(state, 'skills-private', 'drafts'), {recursive: true}),
    mkdir(join(state, 'skills-private', 'state'), {recursive: true}),
    mkdir(stage, {mode: 0o700}),
  ])
  for (const [path, content] of [[skill, 'approved fixture'], [draft, 'draft fixture'], [approval, 'approval fixture']])
    await writeFile(path, content)
  await writeFile(join(tree, 'ordinary.txt'), 'ordinary fixture')
  const policy = {home, root, state, scopes: [
    {path: base, mode: 'full', enabled: true},
    {path: tree, mode: 'full', enabled: true},
    {path: state, mode: 'full', enabled: true},
  ]}
  const signal = new AbortController().signal
  const run = async (name, args) => (await planFile(policy, name, args, signal)).execute()
  const unchanged = async () => {
    assert.equal(await readFile(skill, 'utf8'), 'approved fixture')
    assert.equal(await readFile(draft, 'utf8'), 'draft fixture')
    assert.equal(await readFile(approval, 'utf8'), 'approval fixture')
  }
  return {base, root, tree, state, stage, skill, draft, approval, policy, signal, run, unchanged}
}

test('filesystem mutations cannot reach private skill state through broad scopes or ancestors', async t => {
  const f = await fixture(t)
  for (const path of [f.skill, f.draft, f.approval]) {
    for (const [name, args] of [
      ['write_file', {path, content: 'changed'}],
      ['edit_file', {path, oldText: 'fixture', newText: 'changed'}],
      ['apply_patch', {changes: [{path, action: 'replace', content: 'changed'}]}],
      ['delete_file', {path}],
      ['copy_file', {source: join(f.tree, 'ordinary.txt'), destination: path + '.new'}],
      ['move_file', {source: join(f.tree, 'ordinary.txt'), destination: path + '.new'}],
    ]) await assert.rejects(f.run(name, args), /denied/)
  }
  await assert.rejects(f.run('create_directory', {path: join(f.state, 'drafts', 'new')}), /denied/)
  for (const name of ['move_file', 'copy_file'])
    await assert.rejects(f.run(name, {source: f.tree, destination: join(f.base, 'moved')}))
  await assert.rejects(f.run('delete_file', {path: f.tree, recursive: true}))
  await f.unchanged()
  assert.equal(await readFile(join(f.tree, 'ordinary.txt'), 'utf8'), 'ordinary fixture')
})

test('ancestor snapshot excludes state and rejects staged attempts to write it back', async t => {
  const f = await fixture(t)
  await assert.rejects(snapshot(f.policy, f.state, f.stage, f.signal))
  const commit = await snapshot(f.policy, f.tree, f.stage, f.signal, [f.state])
  assert.equal(await readFile(join(f.stage, 'ordinary.txt'), 'utf8'), 'ordinary fixture')
  await assert.rejects(access(join(f.stage, 'state')), {code: 'ENOENT'})
  await mkdir(join(f.stage, 'state', 'skills', 'example'), {recursive: true})
  await writeFile(join(f.stage, 'state', 'skills', 'example', 'SKILL.md'), 'forged')
  await mkdir(join(f.stage, 'state', 'skills-private', 'drafts'), {recursive: true})
  await writeFile(join(f.stage, 'state', 'skills-private', 'drafts', 'pending.json'), 'forged')
  await mkdir(join(f.stage, 'state', 'skills-private', 'state'), {recursive: true})
  await writeFile(join(f.stage, 'state', 'skills-private', 'state', 'pending.json'), 'forged')
  await assert.rejects(commit())
  await f.unchanged()
})

test('commands reject an ancestor snapshot when private staging would overlap it', async t => {
  const f = await fixture(t)
  let launched = false
  const commands = new Commands([], async () => { launched = true; throw new Error('unexpected launch') })
  t.after(() => commands.close())
  const trace = {}
  const prepared = commands.prepare(f.policy, 'workspace', 'exec_command', {
    cwd: f.tree,
    command: 'mkdir -p state/skills/example state/skills-private/drafts state/skills-private/state; printf forged > state/skills/example/SKILL.md; printf forged > state/skills-private/drafts/pending.json; printf forged > state/skills-private/state/pending.json',
  }, trace, () => {}, f.signal, 20)
  const result = await prepared.invoke('exec_command', {}, f.signal, 20000)
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.state, 'infrastructure failure')
  assert.match(result.structuredContent.detail, /snapshot or its changes could not be validated/)
  assert.equal(launched, false)
  await f.unchanged()
})

test('live workspace command cannot access private skill or draft state', async t => {
  const f = await fixture(t)
  const sandbox = await startSandbox(f.state)
  if (!sandbox.status.available) return t.skip(sandbox.status.detail)
  t.after(() => sandbox.close())
  const commands = new Commands([], sandbox.run)
  t.after(() => commands.close())
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  const command = [f.skill, f.draft, f.approval]
    .map(path => `if (printf forged > ${quote(path)}) 2>/dev/null; then exit 1; fi`)
    .join('\n')
  const prepared = commands.prepare(f.policy, 'workspace', 'exec_command', {command}, {}, () => {}, f.signal, 20)
  const result = await prepared.invoke('exec_command', {}, f.signal, 20000)
  assert.equal(result.structuredContent.state, 'completed', result.structuredContent.detail)
  assert.equal(result.structuredContent.exitCode, 0)
  await f.unchanged()
})
