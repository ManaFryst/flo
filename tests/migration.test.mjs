import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dataDirectory, Files } from '../server/persistence.ts'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'flo-migration-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const share = join(home, '.local', 'share')
  mkdirSync(share, { recursive: true, mode: 0o700 })
  return { home, flo: join(share, 'flo'), yaz: join(share, 'yaz') }
}

function writeData(directory, name, contents) {
  const path = join(directory, name)
  writeFileSync(path, contents, { mode: 0o600 })
  return path
}

function mode(path) {
  return lstatSync(path).mode & 0o777
}

test('uses the Flo data directory in a fresh home', t => {
  const { home, flo, yaz } = fixture(t)
  assert.equal(dataDirectory(home, {}), flo)
  assert.equal(existsSync(yaz), false)
})

test('migration keeps secret configuration, tool grants, and journal runs byte-for-byte in private files', t => {
  const { home, flo, yaz } = fixture(t)
  const toolId = 'fixture:lookup'
  const capabilities = {
    servers: [{
      config: {
        id: 'fixture', name: 'Café', enabled: true, transport: 'http', timeout: 4,
        url: 'http://127.0.0.1:8001', token: 'fixture-token', headers: { 'X-Fixture': 'fixture-header-secret' },
      },
      confirmed: true,
      revision: 'fixture-revision',
      specs: [{ id: toolId, originalName: 'lookup', description: '', inputSchema: { type: 'object' }, enabled: true, permission: 'allow' }],
    }],
    limits: { iterations: 12, calls: 24, toolSeconds: 60, activeSeconds: 600, resultBytes: 16384, repeats: 3 },
    grants: { [toolId]: { enabled: true, permission: 'allow', version: 'fixture-version' } },
  }
  const records = [{
    run: {
      id: 'fixture-run', state: 'completed', provider: 'Fixture', model: 'mock',
      iterations: 2, executed: 1, steps: [],
    },
    exchanges: [
      { role: 'assistant', tool_calls: [{ id: 'fixture-call', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'fixture-call', content: 'Réponse' },
    ],
    answer: 'Réponse',
    scope: 'fixture-thread',
  }]
  const data = {
    'servers.json': Buffer.from(`${JSON.stringify(capabilities, null, 2)}\n`),
    'runs.json': Buffer.from(`${JSON.stringify(records, null, 2)}\r\n`),
  }
  mkdirSync(yaz, { mode: 0o700 })
  for (const [name, bytes] of Object.entries(data)) writeData(yaz, name, bytes)

  assert.equal(dataDirectory(home, {}), flo)
  assert.ok(lstatSync(flo).isDirectory())
  assert.equal(mode(flo), 0o700)
  assert.equal(mode(yaz), 0o700)
  assert.deepEqual(readdirSync(yaz).sort(), Object.keys(data).sort())
  for (const [name, bytes] of Object.entries(data)) {
    const source = join(yaz, name)
    const destination = join(flo, name)
    assert.ok(lstatSync(destination).isFile())
    assert.equal(mode(destination), 0o600)
    assert.deepEqual(readFileSync(destination), bytes)
    assert.equal(mode(source), 0o600)
    assert.deepEqual(readFileSync(source), bytes)
  }
  const files = new Files(flo)
  assert.deepEqual(files.read('servers', null), capabilities)
  assert.deepEqual(files.read('runs', null), records)
})

test('an unmarked Flo directory conflicts with legacy data without changing either directory', t => {
  const { home, flo, yaz } = fixture(t)
  mkdirSync(yaz, { mode: 0o700 })
  mkdirSync(flo, { mode: 0o700 })
  const legacy = writeData(yaz, 'servers.json', '{"servers":[]}\n')
  const existing = writeData(flo, 'runs.json', '[]\n')

  assert.throws(() => dataDirectory(home, {}), /conflict|already exists/i)
  assert.deepEqual(readdirSync(yaz), ['servers.json'])
  assert.deepEqual(readdirSync(flo), ['runs.json'])
  assert.equal(readFileSync(legacy, 'utf8'), '{"servers":[]}\n')
  assert.equal(readFileSync(existing, 'utf8'), '[]\n')
  assert.equal(mode(yaz), 0o700)
  assert.equal(mode(flo), 0o700)
  assert.equal(mode(legacy), 0o600)
  assert.equal(mode(existing), 0o600)
})

test('a successful migration prevents later copies after both directories are edited', t => {
  const { home, flo, yaz } = fixture(t)
  mkdirSync(yaz, { mode: 0o700 })
  writeData(yaz, 'servers.json', '{"servers":[]}\n')
  writeData(yaz, 'runs.json', '[]\n')
  assert.equal(dataDirectory(home, {}), flo)
  assert.equal(readFileSync(join(flo, 'runs.json'), 'utf8'), '[]\n')

  writeData(yaz, 'servers.json', '{"change":"legacy edit"}\n')
  writeData(flo, 'servers.json', '{"change":"Flo edit"}\n')
  rmSync(join(flo, 'runs.json'))
  const floEntries = readdirSync(flo).sort()

  assert.equal(dataDirectory(home, {}), flo)
  assert.deepEqual(readdirSync(flo).sort(), floEntries)
  assert.equal(readFileSync(join(flo, 'servers.json'), 'utf8'), '{"change":"Flo edit"}\n')
  assert.equal(readFileSync(join(yaz, 'servers.json'), 'utf8'), '{"change":"legacy edit"}\n')
  assert.equal(readFileSync(join(yaz, 'runs.json'), 'utf8'), '[]\n')
})

test('rejects a symlink at the legacy directory or inside it without publishing Flo data', async t => {
  await t.test('legacy directory is a symlink', t => {
    const { home, flo, yaz } = fixture(t)
    const target = join(home, 'legacy-target')
    mkdirSync(target, { mode: 0o700 })
    const data = writeData(target, 'servers.json', '{"servers":[]}\n')
    symlinkSync(target, yaz)

    assert.throws(() => dataDirectory(home, {}))
    assert.equal(existsSync(flo), false)
    assert.equal(readlinkSync(yaz), target)
    assert.equal(readFileSync(data, 'utf8'), '{"servers":[]}\n')
  })

  await t.test('legacy data file is a symlink', t => {
    const { home, flo, yaz } = fixture(t)
    const target = writeData(home, 'other-runs.json', '[]\n')
    mkdirSync(yaz, { mode: 0o700 })
    const source = writeData(yaz, 'servers.json', '{"servers":[]}\n')
    const linkedFile = join(yaz, 'runs.json')
    symlinkSync(target, linkedFile)

    assert.throws(() => dataDirectory(home, {}))
    assert.equal(existsSync(flo), false)
    assert.equal(readlinkSync(linkedFile), target)
    assert.equal(readFileSync(target, 'utf8'), '[]\n')
    assert.equal(readFileSync(source, 'utf8'), '{"servers":[]}\n')
  })
})

test('explicit FLO_DATA_DIR takes precedence over YAZ_DATA_DIR; either bypasses migration', t => {
  const { home, flo, yaz } = fixture(t)
  const floOverride = join(home, 'explicit-flo')
  const yazOverride = join(home, 'explicit-yaz')
  mkdirSync(yaz, { mode: 0o700 })
  mkdirSync(flo, { mode: 0o700 })
  const legacy = writeData(yaz, 'servers.json', '{"servers":[]}\n')
  const existing = writeData(flo, 'runs.json', '[]\n')

  assert.equal(dataDirectory(home, { FLO_DATA_DIR: floOverride, YAZ_DATA_DIR: yazOverride }), floOverride)
  assert.equal(dataDirectory(home, { YAZ_DATA_DIR: yazOverride }), yazOverride)
  assert.deepEqual(readdirSync(flo), ['runs.json'])
  assert.deepEqual(readdirSync(yaz), ['servers.json'])
  assert.equal(readFileSync(existing, 'utf8'), '[]\n')
  assert.equal(readFileSync(legacy, 'utf8'), '{"servers":[]}\n')
})
