import assert from 'node:assert/strict'
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { after, test } from 'node:test'
import { startSandbox, SandboxQuotaError, recoverCommands } from '../server/sandbox.ts'

const privateState = await mkdtemp(join(tmpdir(), 'flo-sandbox-state-'))
after(() => rm(privateState, { recursive: true, force: true }))
const {status:probe, run:sandbox} = await startSandbox(privateState)
const live = { skip: probe.available ? false : probe.detail }

test('startup pins a private quota binary; a broken rebuild cannot reuse it', live, async t => {
  const {outer,root} = await fixture(t)
  const state = join(outer, 'state')
  await mkdir(state, {mode:0o700})
  // Isolate the source edit from other services and parallel tests.
  for (const file of ['sandbox.ts','sandbox-linux.ts','quota.c'])
    await copyFile(new URL('../server/'+file, import.meta.url), join(outer,file))
  const {startSandbox} = await import(join(outer,'sandbox.ts'))
  const first = await startSandbox(state)
  assert.ok(first.status.available, first.status.detail)
  const [build] = await readdir(state)
  const binary = join(state,build,'quota')
  assert.equal((await stat(join(state,build))).mode & 0o777, 0o700)
  assert.equal((await stat(binary)).mode & 0o777, 0o500)
  await writeFile(join(outer,'quota.c'), '#error broken fixture\n')
  const next = await startSandbox(state)
  assert.equal(next.status.available, false)
  assert.match(next.status.detail, /build quota helper/)
  assert.equal(next.run, undefined)
  assert.deepEqual(await readdir(state), [build])
  const run = command => first.run({root, command, cwd:'.', readOnly:false, quotaBytes:65536,
    timeoutMs:3000, signal:AbortSignal.timeout(5000), onOutput:()=>{}})
  assert.equal((await run('printf ok > result')).exitCode, 0)
  assert.equal(await readFile(join(root,'result'),'utf8'), 'ok')
  await assert.rejects(run('head -c 70000 /dev/zero > big; true'), /quota exceeded/)
  await rm(binary)
  await copyFile('/usr/bin/true', binary)
  await assert.rejects(run('true'), /helper changed/)
  await first.close()
  assert.deepEqual(await readdir(state), [])
})

test('aggregate quota includes child processes, scratch, overwrites, deleted files and sparse growth',live,async t=>{
  const {root}=await fixture(t)
  for(const command of [
    'head -c 40000 /dev/zero > first; (head -c 40000 /dev/zero > /tmp/child); true',
    'head -c 40000 /dev/zero > repeat; head -c 40000 /dev/zero > repeat',
    'head -c 40000 /dev/zero > old; rm old; head -c 40000 /dev/zero > new',
    `python -c 'open("sparse","w").truncate(100000)'`,
  ]) await assert.rejects(execute(root,command,{quotaBytes:65536}),SandboxQuotaError)
  await assert.rejects(execute(root,'touch unsafe',{quotaBytes:0}),/quota/)
  await assert.rejects(access(join(root,'unsafe')))
  assert.notEqual((await execute(root,`python3 -c 'import os; os.symlink("first","unsafe")'`)).exitCode,0)
  await assert.rejects(access(join(root,'unsafe')))
})

test('restart reclaims abandoned command staging after transient unit teardown',live,async t=>{
  const {outer,root}=await fixture(t)
  const stale=join(outer,'command-9999999-'+crypto.randomUUID())
  const oldBuild=join(outer,'quota-9999999-'+crypto.randomUUID())
  await mkdir(oldBuild)
  await mkdir(stale)
  await writeFile(join(stale,'partial'),'fixture')
  await recoverCommands(outer)
  await assert.rejects(access(oldBuild), {code:'ENOENT'})
  await assert.rejects(access(stale))
  await access(root)
})

test('sandbox availability is explicit and reports the pinned version', () => {
  assert.equal(probe.version, '0.179.0')
  assert.equal(typeof probe.available, 'boolean')
  assert.ok(probe.detail && probe.limits)
})

async function fixture(t) {
  const outer = await mkdtemp(join(tmpdir(), 'flo-sandbox-test-'))
  const root = join(outer, 'snapshot')
  await mkdir(root, { mode: 0o700 })
  t.after(() => rm(outer, { recursive: true, force: true }))
  return { outer, root }
}

async function execute(root, command, options = {}) {
  const output = { stdout: '', stderr: '' }
  const result = await sandbox({
    root, cwd: '.', command, readOnly: false, timeoutMs: 3000, signal: new AbortController().signal,
    ...options,
    onOutput: (stream, text) => {
      output[stream] += text
      options.onOutput?.(stream, text)
    },
  })
  return { ...result, ...output }
}

test('sandbox rejects escaping cwd and a pre-cancelled command does not execute', live, async t => {
  const { root } = await fixture(t)
  await assert.rejects(execute(root, 'touch unsafe', { cwd: '../outside' }), /relative/)
  assert.equal((await execute(root, 'touch unsafe', { signal: AbortSignal.abort() })).exitCode, null)
  await assert.rejects(access(join(root, 'unsafe')), { code: 'ENOENT' })
})

test('sandbox mounts a snapshot read-only or writable and keeps UTF-8 output separate', live, async t => {
  const { outer, root } = await fixture(t)
  await writeFile(join(outer, 'hidden'), 'host-only')
  await mkdir(join(root, 'sub'))
  await writeFile(join(root, 'sub', 'original'), 'snapshot')
  const command = `
    [[ $PWD == /workspace/sub && $(cat original) == snapshot && ! -e ${JSON.stringify(join(outer, 'hidden'))} ]] || exit 2
    [[ ! -e /etc && ! -e /proc && ! -e /sys && ! -e /run && ! -e /home && ! -e /usr/sbin ]] || exit 3
    [[ $HOME == /nonexistent && $TMPDIR == /tmp && -z \${XDG_RUNTIME_DIR+x} ]] || exit 4
    touch "$TMPDIR/scratch" || exit 5
    printf 'error ✓' >&2
    printf 'out ✓'
    printf edited > original || exit 43
  `
  const read = await execute(root, command, { cwd: 'sub', readOnly: true })
  assert.equal(read.exitCode, 43)
  assert.equal(read.stdout, 'out ✓')
  assert.match(read.stderr, /^error ✓.*Read-only file system/s)
  assert.equal(await readFile(join(root, 'sub', 'original'), 'utf8'), 'snapshot')
  assert.equal((await execute(root, command, { cwd: 'sub' })).exitCode, 0)
  assert.equal(await readFile(join(root, 'sub', 'original'), 'utf8'), 'edited')
  assert.equal(await readFile(join(outer, 'hidden'), 'utf8'), 'host-only')
  assert.equal((await execute(root, '[[ ! -e /tmp/scratch ]]')).exitCode, 0)
})

test('distro Python runs unittest with stdlib extensions and no host access', live, async t => {
  const { outer, root } = await fixture(t)
  await writeFile(join(outer, 'remote.json'), '{"sessions":[]}', {mode:0o600})
  const addr = join(outer, 'host.sock')
  const unix = createServer()
  await new Promise((resolve, reject) => unix.once('error', reject).listen(addr, resolve))
  t.after(() => unix.close())
  const tcp = createServer()
  await new Promise((resolve, reject) => tcp.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => tcp.close())
  const previous = process.env.FLO_SANDBOX_HOST_FIXTURE
  process.env.FLO_SANDBOX_HOST_FIXTURE = 'synthetic-host-environment'
  t.after(() => {
    if (previous === undefined) delete process.env.FLO_SANDBOX_HOST_FIXTURE
    else process.env.FLO_SANDBOX_HOST_FIXTURE = previous
  })
  await writeFile(join(root, 'test_isolation.py'), `
import ctypes, errno, os, resource, socket, sqlite3, ssl, sys, unittest, zlib

class Isolation(unittest.TestCase):
    def test_runtime(self):
        self.assertEqual(zlib.decompress(zlib.compress(b"flo")), b"flo")
        self.assertEqual(sqlite3.connect(":memory:").execute("select 42").fetchone(), (42,))
        self.assertTrue(ssl.OPENSSL_VERSION)
        self.assertFalse(any("site-packages" in p or "dist-packages" in p for p in sys.path))
        self.assertNotIn("FLO_SANDBOX_HOST_FIXTURE", os.environ)
        self.assertFalse(os.path.exists(${JSON.stringify(join(outer,'remote.json'))}))
        self.assertEqual(resource.getrlimit(resource.RLIMIT_FSIZE), (16 * 1024 * 1024,) * 2)
        self.assertEqual(resource.getrlimit(resource.RLIMIT_NOFILE), (128, 128))
        self.assertEqual(resource.getrlimit(resource.RLIMIT_CORE), (0, 0))

    def test_namespaces(self):
        libc = ctypes.CDLL(None, use_errno=True)
        self.assertEqual(libc.prctl(39, 0, 0, 0, 0), 1) # PR_GET_NO_NEW_PRIVS
        self.assertEqual(libc.prctl(21, 0, 0, 0, 0), 2) # PR_GET_SECCOMP
        self.assertEqual(libc.unshare(0x10000000), -1) # CLONE_NEWUSER
        self.assertFalse(os.path.exists("/proc"))
        with self.assertRaises(ProcessLookupError):
            os.kill(${process.pid}, 0)

    def test_sockets(self):
        with self.assertRaises(OSError) as err:
            socket.create_connection(("127.0.0.1", ${tcp.address().port}))
        self.assertEqual(err.exception.errno, errno.EPERM)
        self.assertFalse(os.path.exists(${JSON.stringify(addr)}))
        with socket.socket(socket.AF_UNIX) as channel:
            with self.assertRaises(OSError) as err:
                channel.connect(${JSON.stringify(addr)})
        self.assertEqual(err.exception.errno, errno.EPERM)
`)
  const result = await execute(root, 'python3 -m unittest && python -S -B -c \'import sys; assert sys.flags.no_site\'', { readOnly: true })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.match(result.stderr, /Ran 3 tests/)
  assert.match(result.stderr, /OK/)
})

test('sandbox caps file writes, processes and output', live, async t => {
  const { root } = await fixture(t)
  const file = await execute(root, 'dd if=/dev/zero of=limited bs=1M count=24')
  assert.notEqual(file.exitCode, 0)
  assert.equal((await stat(join(root, 'limited'))).size, 16 * 1024 * 1024)

  const forks = await execute(root, `python3 -S -B - <<'PY'
import errno, os
r, w = os.pipe()
children = []
try:
    for attempt in range(40):
        try:
            child = os.fork()
        except OSError as error:
            assert error.errno == errno.EAGAIN
            break
        if child == 0:
            os.close(w)
            os.read(r, 1)
            os._exit(0)
        children.append(child)
    assert 1 < len(children) < 32
finally:
    os.close(w)
    for child in children:
        os.waitpid(child, 0)
PY`)
  assert.equal(forks.exitCode, 0, forks.stderr)

  const noisy = await execute(root, 'head -c 300000 /dev/zero')
  assert.equal(noisy.exitCode, 0)
  assert.equal(noisy.truncated, true)
  assert.equal(noisy.stdout.length, 256 * 1024)
})

test('normal exit, timeout and cancellation reap detached descendants', live, async t => {
  const { root } = await fixture(t)
  const detach = `
    setsid bash -c 'printf "detached\\n"; trap "" TERM; sleep 0.8; touch detached-write' </dev/null &
    sleep 0.05
  `
  const normal = await execute(root, `${detach} exit 0`)
  assert.equal(normal.exitCode, 0)
  assert.match(normal.stdout, /detached/)
  const timeout = await execute(root, `${detach} sleep 5`, { timeoutMs: 160 })
  assert.equal(timeout.exitCode, null)
  assert.equal(timeout.timedOut, true)
  assert.match(timeout.stdout, /detached/)
  const cancellation = new AbortController()
  const cancelled = await execute(root, `${detach} sleep 5`, {
    signal: cancellation.signal,
    onOutput: (_, text) => { if (text.includes('detached')) cancellation.abort() },
  })
  assert.equal(cancelled.exitCode, null)
  assert.equal(cancelled.timedOut, false)
  await delay(900)
  await assert.rejects(access(join(root, 'detached-write')), { code: 'ENOENT' })
  assert.equal((await execute(root, 'true')).exitCode, 0)
})
