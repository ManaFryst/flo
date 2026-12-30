import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { MediaStore } from '../server/media.ts'
import { PublicError } from '../server/persistence.ts'

const mib = 1024 * 1024
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const local = 'local'
const peer = 'synthetic-paired-session'
const fixturePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR6sAAAAASUVORK5CYII=', 'base64')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'flo-media-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, store: new MediaStore(root) }
}

function request(parts, headers = {}) {
  return Object.assign(Readable.from(parts), { headers })
}

function ffmpeg(args) {
  return execFileSync('/usr/bin/ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args], {
    timeout: 15_000, maxBuffer: mib, stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function image(encoder) {
  return ffmpeg(['-f', 'lavfi', '-i', 'color=red:size=16x16', '-frames:v', '1', '-threads', '1',
    '-c:v', encoder, '-f', 'image2pipe', 'pipe:1'])
}

function video(path, type, duration = '1', audio = false) {
  const webm = type === 'webm'
  ffmpeg(['-f', 'lavfi', '-i', 'color=blue:size=16x16:rate=2',
    ...(audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000', '-c:a', webm ? 'libopus' : 'aac'] : []),
    '-t', duration, '-c:v', webm ? 'libvpx-vp9' : 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', path])
  return readFileSync(path)
}

test('re-encodes JPEG, PNG and WebP by content; JPEG comments are stripped', async t => {
  const { root, store } = fixture(t)
  const jpeg = image('mjpeg')
  const comment = Buffer.from('synthetic private camera information')
  const segment = Buffer.alloc(4)
  segment.writeUInt16BE(0xfffe)
  segment.writeUInt16BE(comment.length + 2, 2)
  const tagged = Buffer.concat([jpeg.subarray(0, 2), segment, comment, jpeg.subarray(2)])
  const examples = [
    ['image/jpeg', tagged],
    ['image/png', image('png')],
    ['image/webp', image('libwebp')],
  ]
  for (const [type, bytes] of examples) {
    const ref = await store.upload(request([bytes.subarray(0, 3), bytes.subarray(3, 9), bytes.subarray(9)], {
      'content-type': 'text/html', 'content-length': String(bytes.length),
    }), local)
    const result = await store.get(ref.hash, local)
    assert.deepEqual(result.ref, ref)
    assert.equal(ref.type, type)
    assert.equal(ref.hash, sha256(result.bytes))
    assert.equal(ref.size, result.bytes.length)
    assert.equal(ref.duration, undefined)
    assert.equal(result.bytes.includes(comment), false)
    assert.equal(statSync(join(root, ref.hash)).mode & 0o777, 0o700)
    assert.equal(statSync(join(root, ref.hash, 'content')).mode & 0o777, 0o600)
    assert.equal(statSync(join(root, ref.hash, 'owners.json')).mode & 0o777, 0o600)
  }
})

test('content deduplicates across separately granted owners and resumes after restart', async t => {
  const { root, store } = fixture(t)
  const png = image('png')
  const first = await store.upload(request([png]), local)
  assert.equal(store.lookup(first.hash, peer), undefined)
  assert.equal(await store.get(first.hash, peer), undefined)
  assert.equal(store.lookup('../outside', local), undefined)
  const second = await store.upload(request([png]), peer)
  assert.deepEqual(second, first)
  assert.deepEqual(readdirSync(root), [first.hash])
  const abandoned = join(root, '.incoming-abandoned')
  mkdirSync(abandoned, { mode: 0o700 })
  writeFileSync(join(abandoned, 'content'), 'synthetic abandoned upload', { mode: 0o600 })
  const restarted = new MediaStore(root)
  assert.deepEqual(readdirSync(root), [first.hash])
  assert.deepEqual(restarted.lookup(first.hash, local), first)
  assert.deepEqual(restarted.lookup(first.hash, peer), first)
  assert.deepEqual((await restarted.get(first.hash, peer)).ref, first)
  assert.equal(readFileSync(join(root, first.hash, 'owners.json'), 'utf8').includes(peer), false)
})

test('rejects unsupported, malformed and oversized requests with safe errors and no stored bytes', async t => {
  const { root, store } = fixture(t)
  const fakePng = Buffer.concat([fixturePng.subarray(0, 12), fixturePng.subarray(-12)])
  for (const req of [
    request([Buffer.from('<html>synthetic non-image</html>')], { 'content-type': 'image/png' }),
    request([fakePng]),
    request([fixturePng.subarray(0, 20)]),
    request([fixturePng], { 'content-length': String(26 * mib) }),
    request([fixturePng.subarray(0, 12), Buffer.alloc(10 * mib)]),
    request([Buffer.from('\0\0\0\x18ftypisom', 'latin1'), Buffer.alloc(25 * mib)]),
    request([fixturePng], { 'content-length': String(fixturePng.length + 1) }),
  ]) {
    await assert.rejects(store.upload(req, local), error => error instanceof PublicError && !error.message.includes(root))
  }
  assert.deepEqual(readdirSync(root), [])
})

test('validates decoded MP4 and WebM video with audio and stores the original bytes', async t => {
  const { root, store } = fixture(t)
  for (const type of ['mp4', 'webm']) {
    const source = join(root, `fixture.${type}`)
    const bytes = video(source, type, '1', true)
    const ref = await store.upload(request([bytes]), local)
    assert.equal(ref.type, `video/${type}`)
    assert.equal(ref.hash, sha256(bytes))
    assert.ok(ref.duration >= 1 && ref.duration < 1.1, String(ref.duration))
    assert.deepEqual((await store.get(ref.hash, local)).bytes, bytes)
  }
})

test('rejects videos without frames, damaged video, generic Matroska and duration above 60 seconds', async t => {
  const { root, store } = fixture(t)
  const long = video(join(root, 'long.mp4'), 'mp4', '60.5')
  const atLimit = video(join(root, 'limit.mp4'), 'mp4', '60')
  assert.equal((await store.upload(request([atLimit]), local)).duration, 60)
  const valid = video(join(root, 'valid.mp4'), 'mp4')
  const truncated = valid.subarray(0, valid.length - 20)
  const corrupt = Buffer.from(valid)
  const payload = corrupt.indexOf('mdat') + 4
  const metadata = corrupt.indexOf('moov') - 4
  assert.ok(payload > 4 && metadata > payload)
  corrupt.fill(0, payload, metadata)
  const mkv = join(root, 'not-webm.mkv')
  ffmpeg(['-f', 'lavfi', '-i', 'color=green:size=16x16', '-frames:v', '2', '-threads', '1',
    '-c:v', 'libvpx-vp9', mkv])
  const audio = join(root, 'audio.mp4')
  ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=48000', '-t', '1', '-threads', '1', '-c:a', 'aac', audio])
  for (const [label, bytes] of [
    ['over 60 seconds', long],
    ['truncated MP4 box', truncated],
    ['invalid encoded frames', corrupt],
    ['generic Matroska', readFileSync(mkv)],
    ['audio-only MP4', readFileSync(audio)],
  ]) {
    await assert.rejects(store.upload(request([bytes]), local), PublicError, label)
  }
})

test('evicts the oldest stored content at the 1 GiB limit without refreshing age on lookup', async t => {
  const { root } = fixture(t)
  const owner = sha256(`flo-media-owner\0${local}`)
  const seeded = []
  // Sparse private fixtures exercise the real byte accounting without writing a GiB.
  for (let i = 0; i < 41; i++) {
    const size = (i < 40 ? 25 : 24) * mib
    const hash = sha256(`synthetic clip ${i}`)
    const dir = join(root, hash)
    mkdirSync(dir, { mode: 0o700 })
    const content = join(dir, 'content')
    writeFileSync(content, '', { mode: 0o600 })
    truncateSync(content, size)
    utimesSync(content, new Date(10_000 + i * 1000), new Date(10_000 + i * 1000))
    writeFileSync(join(dir, 'owners.json'), JSON.stringify({
      ref: { hash, size, type: 'video/mp4', duration: 1 }, owners: [owner],
    }), { mode: 0o600 })
    seeded.push(hash)
  }
  const store = new MediaStore(root)
  assert.ok(store.lookup(seeded[0], local))
  const added = await store.upload(request([image('png')]), local)
  assert.equal(store.lookup(seeded[0], local), undefined)
  assert.ok(store.lookup(seeded[1], local))
  assert.ok(!readdirSync(root).includes(seeded[0]))
  assert.deepEqual(new MediaStore(root).lookup(added.hash, local), added)
})

test('does not read a substituted link, exposed file or altered media payload', async t => {
  const { root, store } = fixture(t)
  const ref = await store.upload(request([image('png')]), local)
  const file = join(root, ref.hash, 'content')
  chmodSync(file, 0o644)
  assert.equal(store.lookup(ref.hash, local), undefined)
  chmodSync(file, 0o600)
  writeFileSync(file, Buffer.alloc(ref.size))
  assert.deepEqual(store.lookup(ref.hash, local), ref)
  assert.equal(await store.get(ref.hash, local), undefined)
  rmSync(file)
  symlinkSync('owners.json', file)
  assert.equal(await store.get(ref.hash, local), undefined)
})
