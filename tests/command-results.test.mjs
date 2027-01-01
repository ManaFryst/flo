import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Commands } from '../server/commands.ts'
import { startSandbox, SandboxInitializationError } from '../server/sandbox.ts'

const privateState = await mkdtemp(join(tmpdir(), 'flo-command-state-'))
after(() => rm(privateState, { recursive: true, force: true }))
const {status:probe, run:sandbox} = await startSandbox(privateState)
const live = { skip: probe.available ? false : probe.detail }

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'flo-command-results-'))
  const root = join(home, '.flo', 'workspace')
  const state = join(home, 'state')
  await mkdir(root, { recursive: true, mode: 0o700 })
  await mkdir(state, { mode: 0o700 })
  const commands = new Commands([], sandbox)
  const signal = new AbortController().signal
  t.after(async () => {
    await commands.close()
    await rm(home, { recursive: true, force: true })
  })
  return {
    root, signal,
    call(name, args, trace = {}, update = () => {}) {
      const prepared = commands.prepare({ home, root, state, scopes: [] }, 'workspace',
        name, args, trace, update, signal, 5)
      return prepared.invoke(undefined, undefined, signal)
    },
  }
}

test('exhausting scratch quota suppresses validated writeback even on zero exit',live,async t=>{
  const {root,call}=await fixture(t)
  await writeFile(join(root,'note'),'original')
  const result=await call('exec_command',{command:'echo modified > note; for i in 1 2 3; do head -c 12582912 /dev/zero > /tmp/data; done; true'})
  assert.equal(result.structuredContent.state,'write quota exceeded')
  assert.equal(await readFile(join(root,'note'),'utf8'),'original')
})

test('command exit statuses preserve stdout, stderr and the actual code', live, async t => {
  const { call, root } = await fixture(t)
  for (const [command, state, exitCode] of [
    ['true', 'completed', 0],
    ['printf changed > note; exit 42', 'nonzero exit', 42],
    ['exit 127', 'nonzero exit', 127],
    ['uname', 'command not found', 127],
  ]) {
    const result = await call('exec_command', {
      command: `printf 'prior output\\n'; printf 'prior stderr\\n' >&2; ${command}`,
    })
    const info = result.structuredContent
    assert.equal(info.state, state, JSON.stringify(info))
    assert.equal(info.exitCode, exitCode)
    assert.equal(result.isError, exitCode !== 0)
    assert.equal(info.stdout, 'prior output\n')
    if (state === 'command not found') assert.match(info.stderr, /^prior stderr\n.*uname: command not found\n$/s)
    else assert.equal(info.stderr, 'prior stderr\n')
    const output = await call('exec_output', { id: info.id })
    assert.deepEqual(output.structuredContent, info)
  }
  assert.equal(await readFile(join(root, 'note'), 'utf8'), 'changed')
})

test('timeout and cancellation keep both streams and skip snapshot writeback', live, async t => {
  const { call, root } = await fixture(t)
  await writeFile(join(root, 'note'), 'original')
  const prefix = "printf changed > note; printf out; printf err >&2;"
  const timedOut = (await call('exec_command', { command: `${prefix} sleep 5`, timeout: 1 })).structuredContent
  assert.equal(timedOut.state, 'timed out')
  assert.equal(timedOut.exitCode, null)
  assert.equal(timedOut.stdout, 'out')
  assert.equal(timedOut.stderr, 'err')
  assert.equal(await readFile(join(root, 'note'), 'utf8'), 'original')

  const trace = {}
  let started
  const outputReady = new Promise(resolve => { started = resolve })
  const { structuredContent: { id } } = await call('exec_command', {
    command: `${prefix} sleep 0.25; printf ready; sleep 5`, waitMs: 0,
  }, trace, () => {
    if (trace.execution.stdout.includes('ready') || trace.execution.state !== 'running') started()
  })
  await outputReady
  const cancelled = (await call('exec_cancel', { id })).structuredContent
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.exitCode, null)
  assert.equal(cancelled.stdout, 'outready')
  assert.equal(cancelled.stderr, 'err')
  assert.equal(await readFile(join(root, 'note'), 'utf8'), 'original')
})

test('snapshot writeback failure retains the workload exit code and both streams', live, async t => {
  const { call, root } = await fixture(t)
  await writeFile(join(root, 'note'), 'original')
  const result = await call('exec_command', {
    command: `printf out; printf err >&2; printf changed > note
      head -c 1048577 /dev/zero > oversized
      exit 17`,
  })
  const info = result.structuredContent
  assert.equal(info.state, 'infrastructure failure', JSON.stringify(info))
  assert.equal(info.exitCode, 17)
  assert.equal(info.stdout, 'out')
  assert.equal(info.stderr, 'err')
  assert.ok(info.detail)
  assert.equal(result.isError, true)
  assert.equal(await readFile(join(root, 'note'), 'utf8'), 'original')
})

test('sandbox initialization errors are distinct from process exit codes', live, async t => {
  const { root, signal } = await fixture(t)
  await assert.rejects(sandbox({
    root, signal, cwd: '../outside', command: 'true', readOnly: true, timeoutMs: 500,
    onOutput: () => assert.fail('Workload did not start'),
  }), SandboxInitializationError)
})
