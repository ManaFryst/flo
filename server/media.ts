import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { open, realpath, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { MediaRef } from '../src/domain.ts'
import { check, PublicError } from './persistence.ts'

const mib = 1024 * 1024
const imageLimit = 10 * mib
const videoLimit = 25 * mib
const storeLimit = 1024 * mib
const maxEntries = 16_384
const maxOwners = 128
const maxDuration = 60
const imagePixels = 16_777_216
const videoPixels = 8_847_360
const digestPattern = /^[a-f0-9]{64}$/
const badMedia = 'The attachment is invalid or exceeds the media limits.'
const unavailable = 'Media validation is unavailable.'
const storageError = 'The attachment could not be stored.'
const privateRead = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const env = { PATH: '/usr/bin:/bin', LANG: 'C' }
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex')
const jpegEnd = Buffer.from('ffd9', 'hex')
const hashBytes = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const exec = promisify(execFile)

const formats = {
  'image/jpeg': { demuxer: 'jpeg_pipe', encoder: 'mjpeg', options: ['-pix_fmt', 'yuvj444p', '-q:v', '2'] },
  'image/png': { demuxer: 'png_pipe', encoder: 'png', options: [] },
  'image/webp': { demuxer: 'webp_pipe', encoder: 'libwebp', options: ['-lossless', '1', '-compression_level', '2'] },
} as const
type ImageType = keyof typeof formats
type MediaType = ImageType | 'video/mp4' | 'video/webm'
type Entry = { ref: MediaRef; owners: Set<string>; age: bigint }

function isImage(type: string): type is ImageType {
  return Object.hasOwn(formats, type)
}

function identify(prefix: Buffer): MediaType | undefined {
  if (prefix.length < 12) return
  if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return 'image/jpeg'
  if (prefix.subarray(0, 8).equals(pngSignature)) return 'image/png'
  if (prefix.subarray(0, 4).toString('latin1') === 'RIFF' &&
      prefix.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  if (prefix.subarray(4, 8).toString('latin1') === 'ftyp') return 'video/mp4'
  if (prefix.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm'
}

function ownerDigest(owner: string) {
  if (typeof owner === 'string' && owner.length > 0 && owner.length <= 512) {
    return hashBytes(`flo-media-owner\0${owner}`)
  }
}

async function body(req: IncomingMessage) {
  const declared = req.headers['content-length']
  check(declared === undefined || (/^[0-9]+$/.test(declared) && Number(declared) <= videoLimit), badMedia)
  const prefix = Buffer.alloc(12)
  let size = 0
  let type: MediaType | undefined
  let bytes: Buffer | undefined
  const timer = setTimeout(() => req.destroy(), 20_000)
  timer.unref()
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      check(Buffer.isBuffer(chunk), badMedia)
      if (!bytes) {
        chunk.copy(prefix, size, 0, prefix.length - size)
        if (size + chunk.length >= prefix.length) {
          type = identify(prefix)
          check(type, 'Use a JPEG, PNG, WebP, MP4 or WebM attachment.')
          const limit = isImage(type) ? imageLimit : videoLimit
          const capacity = declared === undefined ? limit : Number(declared)
          check(capacity <= limit && capacity >= size + chunk.length, badMedia)
          bytes = Buffer.allocUnsafe(capacity)
          prefix.copy(bytes, 0, 0, size)
        }
      }
      if (bytes) {
        check(size + chunk.length <= bytes.length, badMedia)
        chunk.copy(bytes, size)
      }
      size += chunk.length
    }
    check(type && bytes && (declared === undefined || Number(declared) === size), badMedia)
    return { type, bytes: bytes.subarray(0, size) }
  } finally {
    clearTimeout(timer)
  }
}

// The MOV demuxer also accepts formats such as QuickTime, M4A, HEIF and AVIF.
// Require an MP4-family major brand and leave the track checks to the decoder.
const mp4Brand = /^(?:isom|iso[2-9]|mp4[12]|avc1|av01|dash|M4V |MSNV|cmf[cs]|hevc|hvc1)$/

function mp4Header(bytes: Buffer) {
  let moov = false
  let mdat = false
  let offset = 0
  let boxes = 0
  while (offset < bytes.length && ++boxes <= 65_536) {
    if (offset + 8 > bytes.length) return false
    let length = bytes.readUInt32BE(offset)
    const name = bytes.toString('latin1', offset + 4, offset + 8)
    let header = 8
    if (length === 1) {
      if (offset + 16 > bytes.length) return false
      length = Number(bytes.readBigUInt64BE(offset + 8))
      header = 16
    } else if (length === 0) {
      length = bytes.length - offset
    }
    if (length < header || offset + length > bytes.length) return false
    if (offset === 0 && (name !== 'ftyp' || length < header + 8 ||
        !mp4Brand.test(bytes.toString('latin1', header, header + 4)))) return false
    if (name === 'moov') moov = true
    if (name === 'mdat' && length > header) mdat = true
    offset += length
  }
  return offset === bytes.length && moov && mdat
}

function webmHeader(bytes: Buffer) {
  let offset = 4
  function element(headerEnd: number, id: boolean) {
    const first = bytes[offset]
    if (!first) return
    const length = Math.clz32(first) - 23
    if (length > 4 || offset + length > headerEnd) return
    let value = id ? first : first & (0xff >> length)
    for (let i = 1; i < length; i++) value = value * 256 + bytes[offset + i]
    offset += length
    return value
  }
  const size = element(bytes.length, false)
  if (!size || size > 4096 || offset + size > bytes.length) return false
  const end = offset + size
  let docType: string | undefined
  while (offset < end) {
    const id = element(end, true)
    const length = element(end, false)
    if (!id || length === undefined || offset + length > end) return false
    if (id === 0x4282) {
      if (docType !== undefined || length !== 4) return false
      docType = bytes.toString('latin1', offset, offset + length)
    }
    offset += length
  }
  return docType === 'webm'
}

function checkContainer(type: MediaType, bytes: Buffer) {
  switch (type) {
    case 'image/jpeg':
      check(bytes.subarray(-2).equals(jpegEnd), badMedia)
      break
    case 'image/png':
      check(bytes.subarray(-12).equals(pngEnd), badMedia)
      break
    case 'image/webp':
      check(bytes.readUInt32LE(4) === bytes.length - 8, badMedia)
      break
    case 'video/mp4':
      check(mp4Header(bytes), badMedia)
      break
    case 'video/webm':
      check(webmHeader(bytes), badMedia)
      break
  }
}

const utilities = ['/usr/bin/prlimit', '/usr/bin/ffmpeg', '/usr/bin/ffprobe']
let mediaMounts: Promise<string[]> | undefined
function sandboxMounts() {
  mediaMounts ??= (async () => {
    const { stdout } = await exec('/usr/bin/ldd', utilities, {
      cwd: '/', env: { ...env, LD_LIBRARY_PATH: '/usr/lib' }, timeout: 5_000, maxBuffer: 128 * 1024,
    })
    check(!stdout.includes('=> not found'), unavailable)
    const libraries = new Set<string>()
    for (const line of stdout.split('\n')) {
      if (!/^\s/.test(line)) continue
      for (const path of line.match(/\/(?:usr\/)?lib(?:64)?\/[^\s()]+/g) ?? []) libraries.add(path)
    }
    const mounts = await Promise.all([...utilities, ...libraries].map(async path => ['--ro-bind', await realpath(path), path]))
    return mounts.flat()
  })().catch(() => { throw new PublicError(unavailable) })
  return mediaMounts
}

async function tool(command: 'ffmpeg' | 'ffprobe', input: string, args: string[], outputLimit: number) {
  const mounts = await sandboxMounts()
  return new Promise<Buffer>((resolveOutput, reject) => {
    // Only the submitted file and the system binaries/libraries are mounted.
    // The new network/PID namespaces and read-only root have no host sockets,
    // writable storage, devices, procfs, or private application data.
    const child = spawn('/usr/bin/bwrap', [
      '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup',
      '--disable-userns', '--cap-drop', 'ALL', '--new-session', '--die-with-parent', '--clearenv',
      '--setenv', 'LANG', 'C', ...mounts, '--ro-bind', input, '/input', '--remount-ro', '/',
      '--', '/usr/bin/prlimit', '--as=805306368', '--cpu=20', '--nofile=32', '--core=0', '--fsize=0',
      '--', `/usr/bin/${command}`, ...args,
    ], { cwd: '/', env, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    function terminate() {
      failed = true
      child.kill('SIGKILL')
    }
    const timeout = setTimeout(terminate, 25_000)
    timeout.unref()
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > outputLimit) terminate()
      else chunks.push(chunk)
    })
    // With error logging selected, a decoder diagnostic is also a validation
    // failure, even on versions of the tools that continue after it.
    child.stderr.on('data', terminate)
    child.on('error', () => {
      clearTimeout(timeout)
      reject(new PublicError(unavailable))
    })
    child.on('close', code => {
      clearTimeout(timeout)
      if (failed || code !== 0) reject(new PublicError(badMedia))
      else resolveOutput(Buffer.concat(chunks, size))
    })
  })
}

function inputOptions(demuxer: string, pixels: number) {
  return [
    '-max_alloc', String(128 * mib), '-threads', '1',
    '-max_pixels', String(pixels), '-max_streams', '4', '-err_detect', 'explode',
    '-protocol_whitelist', 'file,pipe', '-f', demuxer,
    ...(demuxer === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    '-i', '/input',
  ]
}

async function sanitizeImage(type: ImageType, input: string) {
  const { demuxer, encoder, options } = formats[type]
  const bytes = await tool('ffmpeg', input, [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-filter_threads', '1',
    ...inputOptions(demuxer, imagePixels),
    '-map', '0:v:0', '-map_metadata', '-1', '-map_chapters', '-1', '-vf', 'sidedata=mode=delete',
    '-frames:v', '1', '-threads', '1', '-c:v', encoder, ...options, '-f', 'image2pipe', 'pipe:1',
  ], imageLimit)
  check(identify(bytes) === type, badMedia)
  checkContainer(type, bytes)
  return bytes
}

type ProbedTrack = {
  index: number
  codec_type: string
  codec_name?: string
  width?: number
  height?: number
  disposition?: { attached_pic?: number }
}
type ProbedPacket = { stream_index: number; pts_time?: string; dts_time?: string; duration_time?: string }
const webmVideo = new Set(['vp8', 'vp9', 'av1'])
const webmAudio = new Set(['vorbis', 'opus'])
const mp4Video = new Set(['h264', 'hevc', 'av1', 'vp8', 'vp9', 'mpeg4'])
const mp4Audio = new Set(['aac', 'opus', 'mp3', 'alac', 'ac3', 'eac3', 'flac'])

async function videoDuration(type: 'video/mp4' | 'video/webm', input: string) {
  const webm = type === 'video/webm'
  const options = inputOptions(webm ? 'matroska' : 'mov', videoPixels)
  const probe = await tool('ffprobe', input, [
    '-hide_banner', '-loglevel', 'error', ...options, '-show_packets',
    '-show_entries', 'stream=index,codec_type,codec_name,width,height:stream_disposition=attached_pic:packet=stream_index,pts_time,dts_time,duration_time:format=duration',
    '-of', 'json',
  ], 4 * mib)
  const { streams, packets, format } = JSON.parse(probe.toString('utf8')) as {
    streams: ProbedTrack[]; packets: ProbedPacket[]; format?: { duration?: string }
  }
  check(Array.isArray(streams) && Array.isArray(packets) && packets.length, badMedia)
  const [video, ...extraVideo] = streams.filter(track => track.codec_type === 'video')
  const [audio, ...extraAudio] = streams.filter(track => track.codec_type === 'audio')
  check(video && !extraVideo.length && !extraAudio.length && streams.length === (audio ? 2 : 1), badMedia)
  check(!video.disposition?.attached_pic && (webm ? webmVideo : mp4Video).has(video.codec_name ?? '') &&
    video.width && video.height && video.width > 0 && video.height > 0 && video.width * video.height <= videoPixels, badMedia)
  check(!audio || (webm ? webmAudio : mp4Audio).has(audio.codec_name ?? ''), badMedia)

  let first = Infinity
  let last = -Infinity
  for (const packet of packets) {
    const start = Number(packet.pts_time ?? packet.dts_time)
    const length = Number(packet.duration_time ?? 0)
    check((packet.stream_index === video.index || packet.stream_index === audio?.index) &&
      Number.isFinite(start) && Number.isFinite(length) && length >= 0, badMedia)
    first = Math.min(first, start)
    last = Math.max(last, start + length)
  }
  const declared = format?.duration === undefined ? 0 : Number(format.duration)
  const packetDuration = Math.round((last - Math.max(0, first)) * 1_000_000) / 1_000_000
  check(Number.isFinite(declared) && declared >= 0 && Math.max(packetDuration, declared) <= maxDuration, badMedia)

  const decoded = await tool('ffmpeg', input, [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-filter_threads', '1',
    '-abort_on', 'empty_output_stream', '-progress', 'pipe:1', ...options,
    '-map', `0:${video.index}`, ...(audio ? ['-map', `0:${audio.index}`] : []),
    '-threads', '1', '-fps_mode', 'passthrough', '-f', 'null', '-',
  ], 64 * 1024)
  const progress = decoded.toString('latin1')
  const frames = [...progress.matchAll(/^frame=\s*([0-9]+)$/gm)]
  check(progress.trimEnd().endsWith('progress=end') && Number(frames.at(-1)?.[1]) > 0, badMedia)
  const decodedDuration = [...progress.matchAll(/^out_time_us=(-?[0-9]+)$/gm)]
    .reduce((longest, match) => Math.max(longest, Number(match[1]) / 1_000_000), 0)
  const duration = Math.max(declared, decodedDuration, packetDuration)
  check(duration > 0 && duration <= maxDuration, badMedia)
  return duration
}

function privateDirectory(path: string) {
  const info = lstatSync(path)
  check(info.isDirectory() && !(info.mode & 0o077), 'Use a private media directory (mode 0700).')
}

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function saveOwners(path: string, entry: Entry) {
  writeFileSync(path, JSON.stringify({ ref: entry.ref, owners: [...entry.owners] }), { mode: 0o600, flag: 'wx', flush: true })
}

function loadEntry(directory: string, hash: string): Entry | undefined {
  const path = join(directory, hash)
  try {
    privateDirectory(path)
    const info = lstatSync(join(path, 'content'), { bigint: true })
    if (!info.isFile() || (info.mode & 0o077n) || info.nlink !== 1n || info.size <= 0n || info.size > BigInt(videoLimit)) return
    const fd = openSync(join(path, 'owners.json'), privateRead)
    const metadata = Buffer.alloc(12 * 1024)
    let length: number
    try {
      const ownerInfo = fstatSync(fd)
      if (!ownerInfo.isFile() || (ownerInfo.mode & 0o077) || ownerInfo.nlink !== 1 ||
          ownerInfo.size >= metadata.length) return
      length = readSync(fd, metadata)
      if (length !== ownerInfo.size) return
    } finally {
      closeSync(fd)
    }
    if (length === metadata.length) return
    const { ref, owners } = JSON.parse(metadata.toString('utf8', 0, length)) as { ref: MediaRef; owners: string[] }
    if (!ref || ref.hash !== hash || ref.size !== Number(info.size)) return
    if (isImage(ref.type)) {
      if (ref.duration !== undefined || ref.size > imageLimit) return
    } else if (!['video/mp4', 'video/webm'].includes(ref.type) || typeof ref.duration !== 'number' ||
        !Number.isFinite(ref.duration) || ref.duration <= 0 || ref.duration > maxDuration) return
    if (!Array.isArray(owners) || !owners.length || owners.length > maxOwners || !owners.every(owner =>
      typeof owner === 'string' && digestPattern.test(owner))) return
    const { type, size, duration } = ref
    return { ref: { hash, type, size, ...(duration === undefined ? {} : { duration }) },
      owners: new Set(owners), age: info.mtimeNs }
  } catch {
    return
  }
}

export class MediaStore {
  readonly #directory: string
  readonly #entries = new Map<string, Entry>()
  #uploads = 0
  #size = 0

  constructor(directory: string) {
    this.#directory = resolve(directory)
    check(this.#directory !== process.cwd() && !this.#directory.startsWith(process.cwd() + sep),
      'Keep Flo media outside the served directory.')
    try {
      mkdirSync(this.#directory, { recursive: true, mode: 0o700 })
      privateDirectory(this.#directory)
      for (const name of readdirSync(this.#directory)) {
        if (/^\.(?:incoming|evicted)-[a-zA-Z0-9-]+$/.test(name)) {
          rmSync(join(this.#directory, name), { recursive: true, force: true })
        } else if (digestPattern.test(name)) {
          const entry = loadEntry(this.#directory, name)
          if (entry) {
            this.#entries.set(name, entry)
            this.#size += entry.ref.size
          }
        }
      }
      this.#evict(0, 0)
    } catch (error) {
      if (error instanceof PublicError) throw error
      throw new PublicError(storageError)
    }
  }

  #evict(bytes: number, count: number) {
    if (this.#size + bytes <= storeLimit && this.#entries.size + count <= maxEntries) return
    const oldest = [...this.#entries].sort(([hashA, a], [hashB, b]) =>
      a.age === b.age ? hashA.localeCompare(hashB) : a.age < b.age ? -1 : 1)
    for (const [hash, entry] of oldest) {
      if (this.#size + bytes <= storeLimit && this.#entries.size + count <= maxEntries) break
      const discarded = join(this.#directory, `.evicted-${randomUUID()}`)
      renameSync(join(this.#directory, hash), discarded)
      this.#entries.delete(hash)
      this.#size -= entry.ref.size
      syncDirectory(this.#directory)
      rmSync(discarded, { recursive: true, force: true })
    }
  }

  async upload(req: IncomingMessage, owner: string): Promise<MediaRef> {
    const grant = ownerDigest(owner)
    check(grant, 'Invalid attachment owner.')
    check(this.#uploads < 2, 'Media uploads are busy. Try again.')
    this.#uploads++
    let stage: string | undefined
    try {
      const { type, bytes } = await body(req)
      checkContainer(type, bytes)
      stage = mkdtempSync(join(this.#directory, '.incoming-'))
      const input = join(stage, 'content')
      await writeFile(input, bytes, { mode: 0o600, flag: 'wx', flush: true })
      let output: Buffer = bytes
      let duration: number | undefined
      if (isImage(type)) {
        output = await sanitizeImage(type, input)
        await writeFile(input, output, { flush: true })
      } else {
        duration = await videoDuration(type, input)
      }
      const hash = hashBytes(output)
      const existing = this.#entries.get(hash)
      if (existing) {
        if (!existing.owners.has(grant)) {
          check(existing.owners.size < maxOwners, 'This attachment has reached its owner limit.')
          const owners = new Set(existing.owners).add(grant)
          const stagedOwners = join(stage, 'owners.json')
          saveOwners(stagedOwners, { ...existing, owners })
          const destination = join(this.#directory, hash)
          renameSync(stagedOwners, join(destination, 'owners.json'))
          syncDirectory(destination)
          existing.owners = owners
        }
        return { ...existing.ref }
      }
      const ref: MediaRef = { hash, type, size: output.length, ...(duration === undefined ? {} : { duration }) }
      const entry = { ref, owners: new Set([grant]), age: lstatSync(input, { bigint: true }).mtimeNs }
      saveOwners(join(stage, 'owners.json'), entry)
      syncDirectory(stage)
      this.#evict(ref.size, 1)
      renameSync(stage, join(this.#directory, hash))
      stage = undefined
      this.#entries.set(hash, entry)
      this.#size += ref.size
      syncDirectory(this.#directory)
      return { ...ref }
    } catch (error) {
      if (error instanceof PublicError) throw error
      throw new PublicError(storageError)
    } finally {
      this.#uploads--
      if (stage) {
        try { rmSync(stage, { recursive: true, force: true }) } catch { /* Reclaimed at startup. */ }
      }
    }
  }

  lookup(hash: string, owner: string): MediaRef | undefined {
    if (typeof hash !== 'string' || !digestPattern.test(hash)) return
    const entry = this.#entries.get(hash)
    const grant = ownerDigest(owner)
    if (!grant || !entry?.owners.has(grant)) return
    try {
      const dir = join(this.#directory, hash)
      privateDirectory(dir)
      const info = lstatSync(join(dir, 'content'))
      if (info.isFile() && info.nlink === 1 && !(info.mode & 0o077) && info.size === entry.ref.size) return { ...entry.ref }
    } catch {
      return
    }
  }

  async get(hash: string, owner: string): Promise<{ ref: MediaRef; bytes: Buffer } | undefined> {
    const ref = this.lookup(hash, owner)
    if (!ref) return
    try {
      const file = await open(join(this.#directory, hash, 'content'), privateRead)
      try {
        const info = await file.stat()
        if (!info.isFile() || info.nlink !== 1 || info.size !== ref.size || (info.mode & 0o077)) return
        const bytes = Buffer.alloc(ref.size)
        const { bytesRead } = await file.read(bytes)
        if (bytesRead === ref.size && hashBytes(bytes) === hash && this.lookup(hash, owner)) return { ref, bytes }
      } finally {
        await file.close()
      }
    } catch {
      return
    }
  }
}
