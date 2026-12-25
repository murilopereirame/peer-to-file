import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { AuthDb } from '../src/server/db.ts'
import { createActivityLog } from '../src/server/activity.ts'
import { createCipherKeys } from '../src/server/cipherKeys.ts'
import { createFileHashes } from '../src/server/fileHashes.ts'
import { startHashScanner, type HashScanner } from '../src/server/hashScanner.ts'
import { startServer } from '../src/server/index.ts'
import { createTorrentStore, type TorrentStore } from '../src/server/torrents.ts'
import { silentLogger } from '../src/server/log.ts'
import { testConfig } from './support.ts'

const SIZE = 2 * 1024 * 1024 + 5
const old = new Date('2026-01-02T03:04:05Z')
let dir: string
let db: AuthDb
let store: TorrentStore
let scanner: HashScanner

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'p2f-hs-')))
  db = new AuthDb(':memory:')
  const hashes = createFileHashes(db, silentLogger)
  store = createTorrentStore(createCipherKeys(db.cipherMasterSecret(), (...file) => db.fileKeyId(...file)), hashes)
  scanner = startHashScanner({ roots: () => [dir], store, hashes, activity: createActivityLog(), log: silentLogger, intervalMs: 0 })
})
afterEach(async () => {
  await scanner.stop()
  db.close()
  await fs.rm(dir, { recursive: true, force: true })
})

async function write (name: string, content: Buffer, mtime = old): Promise<string> {
  const abs = path.join(dir, name)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, content)
  await fs.utimes(abs, mtime, mtime)
  return abs
}
const sha = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex')

test('new files are hashed once, in subfolders too, and then answer at once', async () => {
  const content = crypto.randomBytes(SIZE)
  const a = await write('a.bin', content)
  await write('sub/deep/b.bin', crypto.randomBytes(10))
  assert.equal(await scanner.runOnce(), 2)
  assert.equal(await scanner.runOnce(), 0)

  const st = await store.status(a)
  assert.ok(st.ready)
  assert.equal(st.meta.plainSha256, sha(content))
})

test('files still being written, uploads in progress, empty files and symlinks are skipped', async () => {
  await write('fresh.bin', crypto.randomBytes(10), new Date())
  await write(`x.bin.p2f-upload-${crypto.randomUUID()}`, crypto.randomBytes(10))
  await write('empty', Buffer.alloc(0))
  await fs.symlink('/etc/hostname', path.join(dir, 'link'))
  assert.equal(await scanner.runOnce(), 0)
})

test('changed files are hashed again, including an edit that restores the mtime', async () => {
  const content = crypto.randomBytes(SIZE)
  const abs = await write('a.bin', content)
  await scanner.runOnce()

  content[100 * 1024]! ^= 1 // between two samples
  await write('a.bin', content)
  assert.equal(await scanner.runOnce(), 1)
  assert.equal(db.getFileHash(abs)?.plain_sha256, sha(content))

  const longer = Buffer.concat([content, Buffer.from('more')])
  await write('a.bin', longer, new Date('2026-02-02T00:00:00Z'))
  assert.equal(await scanner.runOnce(), 1)
  assert.equal(db.getFileHash(abs)?.plain_sha256, sha(longer))
  assert.equal(await scanner.runOnce(), 0)
})

test('a moved file is served from its saved hashes, then verified', async () => {
  const content = crypto.randomBytes(SIZE)
  const a = await write('a.bin', content)
  await scanner.runOnce()
  const b = path.join(dir, 'b.bin')
  await fs.rename(a, b)
  const { meta } = await store.getMeta(b)
  assert.equal(db.getFileHash(b)?.ctime_ms, null)

  assert.equal(await scanner.runOnce(), 1)
  assert.notEqual(db.getFileHash(b)?.ctime_ms, null)
  assert.equal((await store.getMeta(b)).meta.infoHash, meta.infoHash, 'same content keeps its infohash')
  assert.equal(await scanner.runOnce(), 0)
})

test('verifying replaces hashes that a move carried over wrongly', async () => {
  const content = crypto.randomBytes(SIZE)
  const a = await write('a.bin', content)
  await scanner.runOnce()
  await fs.rm(a)
  content[100 * 1024]! ^= 1
  const b = await write('b.bin', content) // same size, mtime and samples as a.bin
  assert.notEqual((await store.getMeta(b)).plainSha256, sha(content))
  await scanner.runOnce()
  assert.equal((await store.getMeta(b)).plainSha256, sha(content))
})

test('a request takes over a file being hashed', async () => {
  // 100 MB: 1.9 s at background speed.
  const content = crypto.randomBytes(100_000_000)
  const big = await write('big.bin', content)
  const scan = scanner.runOnce()
  await sleep(100)
  assert.equal(db.getFileHash(big), null)
  const started = performance.now()
  const got = await store.getMeta(big)
  assert.ok(performance.now() - started < 1300, 'full speed once requested')
  assert.equal(got.plainSha256, sha(content))
  assert.equal(await scan, 1)
})

test('a request for one file holds up background hashing of another', async () => {
  const big = await write('big.bin', crypto.randomBytes(25_000_000))
  const wanted = path.join(os.tmpdir(), `p2f-wanted-${crypto.randomUUID()}`)
  await fs.writeFile(wanted, crypto.randomBytes(200_000_000))
  try {
    const scan = scanner.runOnce()
    await sleep(50)
    await store.getMeta(wanted)
    assert.equal(db.getFileHash(big), null, 'still waiting')
    assert.equal(await scan, 1)
  } finally {
    await fs.rm(wanted)
  }
})

test('stop abandons a file being hashed', async () => {
  const big = await write('big.bin', crypto.randomBytes(40_000_000))
  const scan = scanner.runOnce()
  await sleep(100)
  const started = performance.now()
  await scanner.stop()
  assert.ok(performance.now() - started < 400)
  assert.equal(await scan, 0)
  assert.equal(db.getFileHash(big), null)
})

test('the server scans its mounts at startup', async () => {
  const abs = await write('a.bin', crypto.randomBytes(1000))
  const running = await startServer(testConfig({ root: dir, hashScanIntervalMs: 60_000 }), silentLogger)
  try {
    for (let i = 0; i < 100 && !running.db.getFileHash(abs); i++) await sleep(20)
    assert.ok(running.db.getFileHash(abs))
  } finally {
    await running.close()
  }
})
