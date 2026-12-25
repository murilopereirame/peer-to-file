import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { Transform } from 'node:stream'
import createTorrent from 'create-torrent'
import parseTorrent, { toMagnetURI, toTorrentFile, type ParsedTorrent } from 'parse-torrent'
import { BrowseError } from './browse.ts'
import { CIPHER_ALGO } from './cipher.ts'
import type { CipherKeys } from './cipherKeys.ts'
import { preHash, type FileFingerprint, type FileHashes, type SavedHashes } from './fileHashes.ts'

export interface RenderedTorrent {
  torrentFile: Uint8Array
  magnet: string
}

export interface TorrentMeta {
  meta: ParsedTorrent
  /** SHA-256 of the original plaintext (hex) — lets a client verify a finished
   * download decrypted and saved correctly, independent of BitTorrent's own
   * per-piece hashing (which only covers the ciphertext reaching the client). */
  plainSha256: string
}

/** Where building a file's metadata stands (see TorrentStore.status). */
export type MetaStatus =
  | { ready: true, meta: TorrentMeta }
  | { ready: false, bytesDone: number, bytesTotal: number }

export interface TorrentStore {
  getMeta (absPath: string): Promise<TorrentMeta>
  /**
   * Like getMeta, but never waits for the hashing: starts it if needed and
   * returns the metadata if it is ready, else how far the hashing is. A
   * failed build rejects (as getMeta would).
   */
  status (absPath: string): Promise<MetaStatus>
  /** The status of a build already running for this file, else null.
   * Starts nothing, so a poll for it is cheap. */
  inProgress (absPath: string): Promise<MetaStatus | null>
}

/**
 * On-demand torrent metadata store. Hashing a file is expensive, so parsed
 * metadata is cached per absolute path and invalidated when size/mtime change.
 * With `saved`, it is also kept in the database (fileHashes.ts), so a restart
 * or a rename doesn't hash the file again.
 * The info dict (and therefore the infohash) is deterministic for unchanged
 * file content, so it survives server restarts — a client holding old metadata
 * can keep downloading after the server comes back.
 *
 * Metadata is built over the file's *ciphertext*, streamed on the fly: the
 * plaintext is read once, encrypted (cipherKeys' deterministic key/IV), and fed
 * straight into create-torrent's piece hasher, which consumes it incrementally
 * — so the piece hashes (and infohash) end up computed over exactly the bytes
 * the webseed and WebRTC seeder serve, without ever materializing the whole
 * ciphertext. The same pass hashes the plaintext for the end-to-end checksum.
 */
export function createTorrentStore (cipherKeys: CipherKeys, saved?: FileHashes): TorrentStore {
  interface Entry {
    key: string
    promise: Promise<TorrentMeta>
    size: number
    /** Plaintext bytes hashed so far. */
    bytesDone: number
    /** Resolves once it is known whether saved hashes can be used: by then
     * `result` is set if they can, else the full hashing has started. */
    lookedUp: Promise<void>
    /** Set once the promise settles. */
    result?: { meta: TorrentMeta } | { error: unknown }
  }
  const cache = new Map<string, Entry>()

  async function entryFor (absPath: string): Promise<Entry> {
    const st = await fs.stat(absPath)
    if (!st.isFile()) {
      throw new BrowseError(400, 'not a file')
    }
    const key = `${st.size}:${st.mtimeMs}`
    let entry = cache.get(absPath)
    if (!entry || entry.key !== key) {
      const fresh: Entry = { key, size: st.size, bytesDone: 0, promise: Promise.resolve(null as unknown as TorrentMeta), lookedUp: Promise.resolve() }
      let onHashing = (): void => {}
      const hashing = new Promise<void>(resolve => { onHashing = resolve })
      fresh.promise = loadOrBuild(absPath, st.size, st.mtimeMs, onHashing, n => { fresh.bytesDone += n })
      const settled = fresh.promise.then(meta => { fresh.result = { meta } }, error => {
        fresh.result = { error }
        // don't cache failures
        if (cache.get(absPath) === fresh) cache.delete(absPath)
      })
      fresh.lookedUp = Promise.race([hashing, settled])
      cache.set(absPath, fresh)
      entry = fresh
    }
    return entry
  }

  async function getMeta (absPath: string): Promise<TorrentMeta> {
    return (await entryFor(absPath)).promise
  }

  async function status (absPath: string): Promise<MetaStatus> {
    const entry = await entryFor(absPath)
    await entry.lookedUp
    if (entry.result) {
      if ('meta' in entry.result) return { ready: true, meta: entry.result.meta }
      throw entry.result.error
    }
    return { ready: false, bytesDone: entry.bytesDone, bytesTotal: entry.size }
  }

  async function loadOrBuild (
    absPath: string, size: number, mtimeMs: number, onHashing: () => void, onBytes: (n: number) => void
  ): Promise<TorrentMeta> {
    if (!saved) {
      onHashing()
      return (await buildMeta(absPath, size, onBytes)).built
    }
    const fp: FileFingerprint = { size, mtimeMs, preHash: await preHash(absPath, size) }
    const hit = await saved.find(absPath, fp)
    if (hit) {
      try {
        return await fromSaved(hit, path.basename(absPath))
      } catch {
        // Unreadable: drop it and hash the file again.
        saved.forget(absPath)
      }
    }
    onHashing()
    const { built, keyId } = await buildMeta(absPath, size, onBytes)
    // A file written to while it was being read has a hash of neither version.
    const after = await fs.stat(absPath)
    if (after.size === size && after.mtimeMs === mtimeMs) {
      saved.save(absPath, fp, keyId, {
        torrent: toTorrentFile({ ...built.meta, announce: [], urlList: [] }),
        plain_sha256: built.plainSha256
      })
    }
    return built
  }

  async function fromSaved (hit: SavedHashes, name: string): Promise<TorrentMeta> {
    let meta = await parseTorrent(hit.torrent)
    if (meta.name !== name) {
      // Renamed since: the piece hashes hold, but the torrent carries the name.
      meta = await parseTorrent(toTorrentFile({ ...meta, info: { ...meta.info, name: Buffer.from(name) } }))
    }
    return { meta, plainSha256: hit.plain_sha256 }
  }

  async function buildMeta (
    absPath: string, size: number, onBytes: (n: number) => void
  ): Promise<{ built: TorrentMeta, keyId: string }> {
    const { key, iv, keyId } = await cipherKeys.getKeys(absPath)
    const plainHash = crypto.createHash('sha256')

    const read = fsSync.createReadStream(absPath)
    // Tap the plaintext for the end-to-end checksum as it flows past.
    const tap = new Transform({
      transform (chunk, _enc, cb) { plainHash.update(chunk as Buffer); onBytes((chunk as Buffer).length); cb(null, chunk) }
    })
    const cipher = crypto.createCipheriv(CIPHER_ALGO, key, iv)
    read.on('error', err => cipher.destroy(err))
    tap.on('error', err => cipher.destroy(err))
    read.pipe(tap).pipe(cipher)

    const meta = await new Promise<ParsedTorrent>((resolve, reject) => {
      // `private` keeps conforming clients off DHT/PEX; announce/urlList live
      // outside the info dict and get filled in per request. `name` is the
      // source basename (a stream has no filename of its own), so what the user
      // asked to download still matches. create-torrent hashes the ciphertext
      // stream incrementally — no whole-file buffer.
      createTorrent(cipher, { name: path.basename(absPath), private: true, pieceLength: pieceLengthFor(size) }, (err, buf) => {
        if (err) { read.destroy(); return reject(err) }
        parseTorrent(buf).then(resolve, reject)
      })
    })

    return { built: { meta, plainSha256: plainHash.digest('hex') }, keyId }
  }

  async function inProgress (absPath: string): Promise<MetaStatus | null> {
    const entry = cache.get(absPath)
    if (!entry || entry.result) return null
    const st = await fs.stat(absPath)
    if (entry.key !== `${st.size}:${st.mtimeMs}`) return null
    return { ready: false, bytesDone: entry.bytesDone, bytesTotal: entry.size }
  }

  return { getMeta, status, inProgress }
}

// Aim for ~1024 pieces, clamped to [256 KiB, 8 MiB]. create-torrent's default
// (16 KiB minimum) produces tens of thousands of pieces for big files, which
// drags transfers down: every piece is a request round-trip, a hash check and
// a browser storage write. Fewer, larger pieces keep the pipe full.
export function pieceLengthFor (size: number): number {
  const target = Math.ceil(size / 1024)
  let pieceLength = 256 * 1024
  while (pieceLength < target && pieceLength < 8 * 1024 * 1024) pieceLength *= 2
  return pieceLength
}

/**
 * Render cached metadata into a .torrent buffer + magnet URI with
 * request-specific tracker and webseed URLs. announce/urlList live outside
 * the info dict, so the infohash stays identical no matter which
 * host/tracker the client reached us on.
 */
export function renderTorrent (
  meta: ParsedTorrent,
  { announce, urlList }: { announce: string[], urlList: string[] }
): RenderedTorrent {
  const shaped = { ...meta, announce, urlList }
  return {
    torrentFile: toTorrentFile(shaped),
    magnet: toMagnetURI(shaped)
  }
}
