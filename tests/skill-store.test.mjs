import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, readFileSync, rmSync, readdirSync, renameSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Files } from '../server/persistence.ts'
import { Skills } from '../server/skills.ts'

const fixtures = []
afterEach(() => {
  for (const {dir, skills} of fixtures.splice(0)) {
    skills.close()
    rmSync(dir, {recursive:true, force:true})
  }
})
function fixture(secrets = () => []) {
  const dir = mkdtempSync(join(tmpdir(), 'flo-skill-test-'))
  try {
    const result = {dir, skills:new Skills(new Files(dir), secrets)}
    fixtures.push(result)
    return result
  } catch (error) {
    rmSync(dir, {recursive:true, force:true})
    throw error
  }
}
function action(skills, item, action) {
  skills.change({action, name:item.name, hash:item.hash, status:item.status})
}
function manual(dir, name, description = 'A description', body = 'Instructions') {
  const path = join(dir, 'skills', name)
  mkdirSync(path)
  writeFileSync(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}`)
  return path
}

test('draft review binds base and complete replacement, with private state preserved', () => {
  const {skills} = fixture()
  skills.draft({name:'hello', description:'First', instructions:'Do this', references:[{path:'references/a.txt', text:'hello'}]}, true, [])
  let item = skills.list()[0]
  assert.equal(item.status, 'draft')
  assert.equal(skills.view(item).files.length, 2)
  action(skills, item, 'approve')
  item = skills.list()[0]
  assert.equal(item.status, 'approved')
  assert.equal(item.localData, true)
  assert.equal(skills.load('hello', 'references/a.txt', []).text, 'hello')
  skills.draft({name:'hello', description:'Second', instructions:'New'}, false, [])
  const draft = skills.list().find(i => i.status === 'draft')
  assert.equal(skills.view(draft).previous.length, 2)
  assert.equal(draft.localData, true)
  assert.equal(skills.catalog([])[0].description, 'First')
  assert.match(skills.load('hello', undefined, []).text, /Do this/)
  action(skills, draft, 'approve')
  assert.throws(() => skills.load('hello', 'references/a.txt', []))
  assert.equal(skills.catalog([])[0].description, 'Second')
})

test('manual edits deactivate skills and stale drafts fail closed', () => {
  const {dir, skills} = fixture()
  const path = manual(dir, 'manual')
  let item = skills.list()[0]
  assert.equal(item.status, 'pending')
  action(skills, item, 'approve')
  skills.draft({name:'manual', description:'Changed', instructions:'Proposed'}, false, [])
  item = skills.list().find(i => i.status === 'draft')
  writeFileSync(join(path, 'SKILL.md'), '---\nname: manual\ndescription: Other\n---\nExternal')
  assert.equal(skills.list().find(i => i.status === 'pending').localData, true)
  assert.equal(skills.list().find(i => i.status === 'draft').stale, true)
  assert.throws(() => action(skills, item, 'approve'))
  assert.throws(() => action(skills, skills.list().find(i => i.status === 'draft'), 'approve'))
  assert.deepEqual(skills.catalog([]), [])
  action(skills, skills.list().find(i => i.status === 'draft'), 'reject')
})

test('manual reject, reapprove, disable, and delete', () => {
  const {dir, skills} = fixture()
  manual(dir, 'manual')
  action(skills, skills.list()[0], 'reject')
  assert.equal(skills.list()[0].status, 'disabled')
  action(skills, skills.list()[0], 'approve')
  action(skills, skills.list()[0], 'disable')
  assert.throws(() => skills.load('manual', undefined, []))
  action(skills, skills.list()[0], 'delete')
  assert.deepEqual(skills.list(), [])
})

test('known secrets and generic credentials never enter management or draft output', () => {
  const secret = 'synthetic-key-value'
  const {dir, skills} = fixture(() => [secret])
  manual(dir, 'manual', 'Description', secret)
  const item = skills.list()[0]
  assert.equal(item.status, 'invalid')
  assert.throws(() => skills.view(item))
  assert.throws(() => action(skills, item, 'approve'))
  skills.draft({name:'new-skill', description:'Safe', instructions:`text ${secret}`}, false, [secret])
  const draft = skills.list().find(i => i.name === 'new-skill')
  assert.ok(!JSON.stringify(skills.view(draft)).includes(secret))
  action(skills, draft, 'approve')
  assert.ok(!skills.load('new-skill', undefined, []).text.includes(secret))
  assert.ok(!readFileSync(join(dir, 'skills', 'new-skill', 'SKILL.md'), 'utf8').includes(secret))
  assert.throws(() => skills.draft({name:'synthetic-key-value', description:'Safe', instructions:'text'}, false, [secret]))
})

test('symlinks, hardlinks, invalid paths and oversized files fail closed', () => {
  const {dir, skills} = fixture()
  const path = manual(dir, 'unsafe')
  symlinkSync('SKILL.md', join(path, 'linked'))
  assert.equal(skills.list()[0].status, 'invalid')
  const second = manual(dir, 'hardlink')
  linkSync(join(second, 'SKILL.md'), join(second, 'copy'))
  assert.equal(skills.list().find(i => i.name === 'hardlink').status, 'invalid')
  assert.throws(() => skills.draft({name:'bad', description:'ok', instructions:'ok', references:[{path:'../escape',text:'x'}]}, false, []))
  assert.throws(() => skills.draft({name:'bad', description:'ok', instructions:'x'.repeat(65537)}, false, []))
})

test('changed manual skill exposes previous revision and needs fresh approval', () => {
  const {dir, skills} = fixture()
  const path = manual(dir, 'example')
  action(skills, skills.list()[0], 'approve')
  const old = skills.list()[0]
  writeFileSync(join(path, 'SKILL.md'), '---\nname: example\ndescription: Updated\n---\nNew body')
  const pending = skills.list()[0]
  assert.equal(pending.status, 'pending')
  assert.match(skills.view(pending).previous[0].text, /Instructions/)
  assert.throws(() => action(skills, old, 'disable'))
  assert.deepEqual(skills.catalog([]), [])
  action(skills, pending, 'approve')
  assert.equal(skills.load('example', undefined, ['New body']).text.includes('New body'), false)
})

test('rejecting a draft restores the approved base', () => {
  const {skills} = fixture()
  skills.draft({name:'example', description:'First', instructions:'Old'}, false, [])
  action(skills, skills.list()[0], 'approve')
  assert.equal(skills.list()[0].localData, false)
  skills.draft({name:'example', description:'Next', instructions:'New'}, false, [])
  action(skills, skills.list().find(i => i.status === 'draft'), 'reject')
  assert.equal(skills.list()[0].status, 'approved')
  assert.match(skills.load('example', undefined, []).text, /Old/)
})

test('short known secrets embedded in content are not exposed', () => {
  const {dir, skills} = fixture(() => ['xy'])
  manual(dir, 'example', 'Description', 'prefixxysuffix')
  assert.equal(skills.list()[0].status, 'invalid')
})

test('disabling or deleting an installation makes its independent draft stale', () => {
  const {skills} = fixture()
  skills.draft({name:'example', description:'First', instructions:'Old'}, false, [])
  action(skills, skills.list()[0], 'approve')
  skills.draft({name:'example', description:'Next', instructions:'New'}, false, [])
  action(skills, skills.list().find(i => i.status === 'approved'), 'disable')
  let draft = skills.list().find(i => i.status === 'draft')
  assert.equal(draft.stale, true)
  assert.match(skills.view(draft).files[0].text, /New/)
  assert.throws(() => action(skills, draft, 'approve'))
  action(skills, skills.list().find(i => i.status === 'disabled'), 'approve')
  draft = skills.list().find(i => i.status === 'draft')
  assert.equal(draft.stale, true)
  action(skills, skills.list().find(i => i.status === 'approved'), 'disable')
  action(skills, skills.list().find(i => i.status === 'disabled'), 'delete')
  draft = skills.list().find(i => i.status === 'draft')
  assert.equal(draft.stale, true)
  action(skills, draft, 'delete')
  assert.deepEqual(skills.list(), [])
})

test('ordinary lifecycle leaves no staged content or locks', () => {
  const {dir, skills} = fixture()
  skills.draft({name:'example', description:'First', instructions:'Old'}, false, [])
  action(skills, skills.list()[0], 'approve')
  skills.draft({name:'example', description:'Next', instructions:'New'}, false, [])
  action(skills, skills.list().find(i => i.status === 'draft'), 'approve')
  action(skills, skills.list()[0], 'delete')
  for (const directory of ['drafts','state','locks','staging']) {
    assert.deepEqual(readdirSync(join(dir, 'skills-private', directory)), [])
  }
})

test('reference edits deactivate a manual skill and mark it private', () => {
  const {dir, skills} = fixture()
  const path = manual(dir, 'example')
  mkdirSync(join(path, 'references'))
  writeFileSync(join(path, 'references', 'one.txt'), 'old')
  assert.equal(skills.list()[0].localData, true)
  action(skills, skills.list()[0], 'approve')
  writeFileSync(join(path, 'references', 'one.txt'), 'new')
  assert.equal(skills.list()[0].status, 'pending')
  assert.equal(skills.list()[0].localData, true)
  assert.deepEqual(skills.catalog([]), [])
})

test('draft validation rejects empty body and file-directory conflicts', () => {
  const {skills} = fixture()
  assert.throws(() => skills.draft({name:'empty', description:'D', instructions:'  '}, false, []))
  assert.throws(() => skills.draft({name:'control', description:'D', instructions:'abc\u0001def'}, false, []))
  assert.throws(() => skills.draft({name:'bad', description:'D', instructions:'Body',
    references:[{path:'ref',text:'one'},{path:'ref/two',text:'two'}]}, false, []))
  assert.throws(() => skills.draft({name:'bad', description:'D', instructions:'Body',
    references:Array.from({length:127}, (_,i) => ({path:`dir/f${i}`,text:'x'}))}, false, []))
  assert.deepEqual(skills.list(), [])
})

test('draft count and total bytes are bounded without breaking catalog', () => {
  const {skills} = fixture()
  for (let i = 0; i < 32; i++) skills.draft({name:`draft-${i}`, description:'D', instructions:'Body'}, false, [])
  assert.throws(() => skills.draft({name:'overflow', description:'D', instructions:'Body'}, false, []))
  assert.equal(skills.list().length, 32)
  assert.deepEqual(skills.catalog([]), [])
})

test('pending draft aggregate cannot exceed four MiB', () => {
  const {skills} = fixture()
  const refs = Array.from({length:14}, (_,i) => ({path:`references/f${i}`,text:'x'.repeat(60000)}))
  for (let i = 0; i < 4; i++) skills.draft({name:`large-${i}`, description:'D', instructions:'Body', references:refs}, false, [])
  assert.throws(() => skills.draft({name:'large-4', description:'D', instructions:'Body', references:refs}, false, []))
  assert.equal(skills.list().length, 4)
  assert.deepEqual(skills.catalog([]), [])
})

test('root and private-directory replacement fail closed', () => {
  const {dir, skills} = fixture()
  const root = join(dir, 'skills')
  renameSync(root, join(dir, 'old-skills'))
  symlinkSync('old-skills', root)
  assert.throws(() => skills.list())
  rmSync(root)
  renameSync(join(dir, 'old-skills'), root)
  for (const name of ['drafts','state','locks','staging']) {
    const path = join(dir, 'skills-private', name)
    const old = join(dir, 'skills-private', `old-${name}`)
    renameSync(path, old)
    symlinkSync(`old-${name}`, path)
    assert.throws(() => skills.list())
    rmSync(path)
    renameSync(old, path)
  }
})

test('pre-existing mode 0755 skills directory is accepted inside private data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flo-skill-test-'))
  const files = new Files(dir)
  mkdirSync(join(dir, 'skills'), {mode:0o755})
  chmodSync(join(dir, 'skills'), 0o755)
  const skills = new Skills(files)
  fixtures.push({dir, skills})
  manual(dir, 'example')
  assert.equal(skills.list()[0].status, 'pending')
})

test('draft scrubs host secrets even if omitted from per-run secrets', () => {
  const {skills} = fixture(() => ['test-host-secret'])
  skills.draft({name:'example', description:'Safe', instructions:'test-host-secret'}, false, [])
  assert.ok(!JSON.stringify(skills.view(skills.list()[0])).includes('test-host-secret'))
})

test('closed store refuses further operations', () => {
  const {skills} = fixture()
  skills.close()
  assert.throws(() => skills.list())
})
