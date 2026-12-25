import fs from 'node:fs/promises'
import crypto from 'node:crypto'
import type { AuthDb, FileHashRow } from './db.ts'
import type { Logger } from './log.ts'

const SAMPLE_COUNT = 16
const SAMPLE_BYTES = 64 * 1024

/** What identifies a file's content without reading all of it. */
export interface FileFingerprint {
  size: number
  mtimeMs: number
  /** SHA-256 (hex) over samples of the file, see preHash. */
  preHash: string
}

/** The part of a saved row that a torrent can be rebuilt from. */
export type SavedHashes = Pick<FileHashRow, 'torrent' | 'plain_sha256'>

/**
 * Hashes 16 blocks of 64 KiB spread evenly from the first byte to the last
 * (or the whole file, when it is no bigger than that). At most 1 MiB is read,
 * so this takes the same moment for a 100 GB file as for a small one.
 */
export async function preHash (absPath: string, size: number): Promise<string> {
  const hash = crypto.createHash('sha256')
  const fh = await fs.open(absPath, 'r')
  try {
    const whole = size <= SAMPLE_COUNT * SAMPLE_BYTES
    const step = whole ? SAMPLE_BYTES : (size - SAMPLE_BYTES) / (SAMPLE_COUNT - 1)
    const buf = Buffer.allocUnsafe(SAMPLE_BYTES)
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      const { bytesRead } = await fh.read(buf, 0, SAMPLE_BYTES, Math.floor(i * step))
      if (bytesRead === 0) break
      hash.update(buf.subarray(0, bytesRead))
    }
  } finally {
    await fh.close()
  }
  return hash.digest('hex')
}

export interface FileHashes {
  /** Saved hashes for this file, or null if it has to be hashed in full. */
  find (absPath: string, fp: FileFingerprint): Promise<SavedHashes | null>
  save (absPath: string, fp: FileFingerprint, keyId: string, hashes: SavedHashes): void
  forget (absPath: string): void
}

/**
 * Full hashes kept in the server's database, so a file is only read end to end
 * once: not again after a restart, nor after a rename or move.
 *
 * This is a cache. A database that can't be read or written costs a re-hash,
 * never a failed download.
 */
export function createFileHashes (db: AuthDb, log: Logger): FileHashes {
  /** Whether the file a row describes is still at the row's own path. */
  async function stillThere (row: FileHashRow): Promise<boolean> {
    try {
      const st = await fs.stat(row.path)
      return st.size === row.size && st.mtimeMs === row.mtime_ms
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      return code !== 'ENOENT' && code !== 'ENOTDIR'
    }
  }

  async function find (absPath: string, fp: FileFingerprint): Promise<SavedHashes | null> {
    try {
      const own = db.getFileHash(absPath)
      if (own) {
        if (own.size === fp.size && own.mtime_ms === fp.mtimeMs && own.pre_hash === fp.preHash) {
          db.touchFileHash(absPath)
          return own
        }
        db.deleteFileHash(absPath)
      }

      // Not known at this path: a renamed or moved file is still recognizable
      // by its fingerprint. Only reuse it if the original is gone. Two files
      // that exist side by side with equal size, mtime and samples can still
      // differ in between (archivers that write a fixed mtime make this
      // possible), and a wrong hash would make the download fail every time.
      const matches = db.findFileHashes(fp.size, fp.mtimeMs, fp.preHash)
      if (matches.length === 0) return null
      for (const row of matches) if (await stillThere(row)) return null
      const moved = matches[0]!
      // The hashes cover the ciphertext, so the file keeps the key it was
      // first hashed with. The old row stays: the file may be moved back.
      db.saveFileHash({ ...moved, path: absPath })
      return moved
    } catch (err) {
      log.warn(`could not look up saved file hashes: ${(err as Error).message}`)
      return null
    }
  }

  function save (absPath: string, fp: FileFingerprint, keyId: string, hashes: SavedHashes): void {
    try {
      db.saveFileHash({
        path: absPath,
        size: fp.size,
        mtime_ms: fp.mtimeMs,
        pre_hash: fp.preHash,
        key_id: keyId,
        torrent: hashes.torrent,
        plain_sha256: hashes.plain_sha256
      })
    } catch (err) {
      log.warn(`could not save file hashes: ${(err as Error).message}`)
    }
  }

  function forget (absPath: string): void {
    try {
      db.deleteFileHash(absPath)
    } catch (err) {
      log.warn(`could not remove saved file hashes: ${(err as Error).message}`)
    }
  }

  return { find, save, forget }
}
