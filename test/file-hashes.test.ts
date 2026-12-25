import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AuthDb } from '../src/server/db.ts'
import { createCipherKeys, type CipherKeys } from '../src/server/cipherKeys.ts'
import { createFileHashes, preHash } from '../src/server/fileHashes.ts'
import { createTorrentStore, type TorrentMeta, type TorrentStore } from '../src/server/torrents.ts'
import { silentLogger } from '../src/server/log.ts'

const SIZE = 3 * 1024 * 1024 + 5
const mtime = new Date('2026-01-02T03:04:05Z')
let dir: string
let db: AuthDb

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'p2f-fh-')))
  db = new AuthDb(':memory:')
})
afterEach(async () => {
  db.close()
  await fs.rm(dir, { recursive: true, force: true })
})

/** A server process' view: same database, empty memory. Counts full hashings. */
function boot (): { store: TorrentStore, keys: CipherKeys, builds: () => number } {
  const real = createCipherKeys(db.cipherMasterSecret(), (...file) => db.fileKeyId(...file))
  let builds = 0
  // The store asks for a key only when it is about to hash a whole file.
  const counting: CipherKeys = { ...real, getKeys: p => { builds++; return real.getKeys(p) } }
  return { store: createTorrentStore(counting, createFileHashes(db, silentLogger)), keys: real, builds: () => builds }
}

async function write (name: string, content: Buffer): Promise<string> {
  const abs = path.join(dir, name)
  await fs.writeFile(abs, content)
  await fs.utimes(abs, mtime, mtime)
  return abs
}

/** Every served piece must match the hashes handed out, and the checksum the file. */
async function assertServes (abs: string, got: TorrentMeta, keys: CipherKeys): Promise<void> {
  const { key, iv, size } = await keys.getKeys(abs)
  const chunks: Buffer[] = []
  for await (const c of keys.encryptedRange(abs, key, iv, 0, size - 1)) chunks.push(c as Buffer)
  const ct = Buffer.concat(chunks)
  const pieces: string[] = []
  for (let i = 0; i < size; i += got.meta.pieceLength) {
    pieces.push(crypto.createHash('sha1').update(ct.subarray(i, i + got.meta.pieceLength)).digest('hex'))
  }
  assert.deepEqual(got.meta.pieces, pieces)
  assert.equal(got.plainSha256, crypto.createHash('sha256').update(await fs.readFile(abs)).digest('hex'))
  assert.equal(got.meta.name, path.basename(abs))
}

test('an unchanged file is not hashed again after a restart', async () => {
  const abs = await write('a.bin', crypto.randomBytes(SIZE))
  const one = boot()
  const first = await one.store.getMeta(abs)
  assert.equal(one.builds(), 1)

  const two = boot()
  const st = await two.store.status(abs)
  assert.ok(st.ready, 'saved hashes answer the first poll')
  assert.equal(two.builds(), 0)
  assert.equal(st.meta.meta.infoHash, first.meta.infoHash)
  await assertServes(abs, st.meta, two.keys)
})

test('a renamed or moved file keeps its hashes, also when moved back and after a restart', async () => {
  const a = await write('a.bin', crypto.randomBytes(SIZE))
  const b = path.join(dir, 'sub', 'b ü.bin')
  await fs.mkdir(path.dirname(b))
  const srv = boot()
  await srv.store.getMeta(a)
  for (const [from, to] of [[a, b], [b, a], [a, b]] as const) {
    await fs.rename(from, to)
    await assertServes(to, await srv.store.getMeta(to), srv.keys)
  }
  assert.equal(srv.builds(), 1)

  const again = boot()
  await assertServes(b, await again.store.getMeta(b), again.keys)
  assert.equal(again.builds(), 0)
})

test('a changed file is hashed again, even with the same size and mtime', async () => {
  const content = crypto.randomBytes(SIZE)
  const abs = await write('a.bin', content)
  await boot().store.getMeta(abs)

  content[0]! ^= 1
  await write('a.bin', content)
  const srv = boot()
  await assertServes(abs, await srv.store.getMeta(abs), srv.keys)
  assert.equal(srv.builds(), 1)

  await fs.appendFile(abs, 'more')
  await assertServes(abs, await srv.store.getMeta(abs), srv.keys)
  assert.equal(srv.builds(), 2)
})

test('an edit between the samples that restores size and mtime is noticed', async () => {
  const content = crypto.randomBytes(SIZE)
  const abs = await write('a.bin', content)
  const srv = boot()
  const before = await srv.store.getMeta(abs)
  const sampled = await preHash(abs, SIZE)

  content[100 * 1024]! ^= 1
  await write('a.bin', content)
  assert.equal(await preHash(abs, SIZE), sampled)
  for (const s of [srv, boot()]) {
    const after = await s.store.getMeta(abs)
    assert.notEqual(after.plainSha256, before.plainSha256)
    await assertServes(abs, after, s.keys)
  }
})

test('a lookalike next to the original is hashed on its own', async () => {
  const content = crypto.randomBytes(SIZE)
  const a = await write('a.bin', content)
  content[100 * 1024]! ^= 1 // between the first two samples
  const b = await write('b.bin', content)
  assert.equal(await preHash(a, SIZE), await preHash(b, SIZE))

  const srv = boot()
  await assertServes(a, await srv.store.getMeta(a), srv.keys)
  await assertServes(b, await srv.store.getMeta(b), srv.keys)
  assert.equal(srv.builds(), 2)
})

test('a file written to while it is hashed is not saved', async () => {
  const abs = await write('a.bin', crypto.randomBytes(SIZE))
  const real = createCipherKeys(db.cipherMasterSecret())
  const keys: CipherKeys = {
    ...real,
    async getKeys (p) {
      const k = await real.getKeys(p)
      await fs.utimes(p, new Date(), new Date())
      return k
    }
  }
  await createTorrentStore(keys, createFileHashes(db, silentLogger)).getMeta(abs)
  assert.equal(db.getFileHash(abs), null)
})

test('an unreadable row or a failing database costs a re-hash, not the download', async () => {
  const abs = await write('a.bin', crypto.randomBytes(SIZE))
  await boot().store.getMeta(abs)
  db.saveFileHash({ ...db.getFileHash(abs)!, torrent: Buffer.from('junk') })
  const srv = boot()
  await assertServes(abs, await srv.store.getMeta(abs), srv.keys)
  assert.equal(srv.builds(), 1)

  const broken = new AuthDb(':memory:')
  broken.close()
  const keys = createCipherKeys(crypto.randomBytes(32))
  await assertServes(abs, await createTorrentStore(keys, createFileHashes(broken, silentLogger)).getMeta(abs), keys)
})

test('pruneFileHashes drops only entries that were not used for the given time', async () => {
  const abs = await write('a.bin', crypto.randomBytes(1024))
  await boot().store.getMeta(abs)
  db.pruneFileHashes(60_000)
  assert.ok(db.getFileHash(abs))
  db.pruneFileHashes(-1000)
  assert.equal(db.getFileHash(abs), null)
})
