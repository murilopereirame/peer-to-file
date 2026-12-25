import fs from 'node:fs/promises'
import type { Stats } from 'node:fs'
import path from 'node:path'
import type { FileHashes } from './fileHashes.ts'
import type { TorrentStore } from './torrents.ts'
import type { ActivityLog } from './activity.ts'
import type { Logger } from './log.ts'

/** A file modified more recently than this may still be being written: leave it for the next scan. */
const SETTLE_MS = 60 * 1000

/** Temporary name of an upload in progress (see app.ts's /api/upload). */
const UPLOAD_TMP = /\.p2f-upload-[0-9a-f-]{36}$/

export interface HashScanner {
  /** Scan once now; returns how many files were hashed. Never rejects. */
  runOnce (): Promise<number>
  /** Stop scanning, abandoning a file being hashed. Resolves once idle. */
  stop (): Promise<void>
}

export interface HashScannerOptions {
  /** Absolute, symlink-resolved directories to scan, read at each scan. */
  roots: () => string[]
  store: TorrentStore
  hashes: FileHashes
  activity: ActivityLog
  log: Logger
  /** Pause between scans. 0 disables them (runOnce still works). */
  intervalMs: number
}

/**
 * Hashes files in the background so that the first download of a file doesn't
 * have to wait for it, and re-hashes files that changed. Only names and stats
 * are read for files whose saved hashes are up to date.
 *
 * One file is hashed at a time, slower than for a request (see torrents.ts).
 */
export function startHashScanner (
  { roots, store, hashes, activity, log, intervalMs }: HashScannerOptions
): HashScanner {
  const abort = new AbortController()
  const { signal } = abort
  let timer: NodeJS.Timeout | undefined
  /** Files that could not be hashed, by path, so they aren't retried until they change. */
  const failed = new Map<string, string>()

  // Symlinks are not followed: a target inside the root is found at its own
  // path (which is the one requests resolve to), one outside is never served.
  async function * files (dir: string): AsyncGenerator<string> {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return // removed meanwhile, or not readable
    }
    for (const entry of entries) {
      if (signal.aborted) return
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) yield * files(abs)
      else if (entry.isFile() && !UPLOAD_TMP.test(entry.name)) yield abs
    }
  }

  /** Whether the file had to be hashed. */
  async function check (abs: string): Promise<boolean> {
    let st: Stats
    try {
      st = await fs.stat(abs)
    } catch {
      return false
    }
    if (st.size === 0 || Math.abs(Date.now() - st.mtimeMs) < SETTLE_MS) return false
    const state = hashes.state(abs, st)
    if (state === 'current') return false
    const version = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`
    if (failed.get(abs) === version) return false
    try {
      if (state === 'missing') await store.prepare(abs, signal)
      // Hashes carried over from another path were only matched by samples.
      if (hashes.state(abs, st) === 'unverified') await store.verify(abs, signal)
      if (hashes.state(abs, st) !== 'current') {
        // Not saved: the file changed meanwhile, or the database can't be
        // written to. Only the first is worth another try.
        failed.set(abs, version)
        return false
      }
      failed.delete(abs)
      return true
    } catch (err) {
      if (!signal.aborted) {
        failed.set(abs, version)
        log.warn(`could not hash ${abs}: ${(err as Error).message}`)
      }
      return false
    }
  }

  async function scan (): Promise<number> {
    let hashed = 0
    try {
      for (const root of new Set(roots())) {
        for await (const abs of files(root)) {
          if (await check(abs)) hashed++
          if (signal.aborted) return hashed
        }
      }
    } catch (err) {
      // The database failed: hashing on would be work that can't be saved.
      log.warn(`background hashing stopped until the next scan: ${(err as Error).message}`)
    }
    if (hashed > 0) {
      const msg = `hashed ${hashed} new or changed file(s) in the background`
      log.info(msg)
      activity.add('server', msg)
    }
    return hashed
  }

  let running: Promise<number> = Promise.resolve(0)
  function runOnce (): Promise<number> {
    running = running.then(scan)
    return running
  }

  async function loop (): Promise<void> {
    await runOnce()
    if (signal.aborted) return
    timer = setTimeout(() => { void loop() }, intervalMs)
    timer.unref()
  }
  if (intervalMs > 0) void loop()

  return {
    runOnce,
    async stop () {
      abort.abort()
      clearTimeout(timer)
      await running
    }
  }
}
