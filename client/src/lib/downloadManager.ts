// Framework-agnostic WebTorrent download engine, ported from the previous
// vanilla-DOM client. Kept outside React on purpose: it owns long-lived,
// highly stateful objects (the WebTorrent client, per-download tick timers,
// service worker registration) that don't map cleanly onto component
// lifecycles. React consumes it as an external store (see
// hooks/useDownloads.ts) via subscribe()/getSnapshot().
import type { WTTorrent, WTServer } from './webtorrent-types'
import { errMessage } from './format'
import {
  createDownloadKeys, createWebSeed, ensureFileDecryptionPatched, fetchTorrentMeta, getServerEcdhPublicKey, importCtrKey, OpfsChunkStore,
  opfsAvailable, rawKeyToBase64, responseFromError, setOpfsWorkerFactory, transferDrainCallbacks, transferKeys, type WebSeed
} from '@p2f/shared'

// The store lives in @p2f/shared (both apps use it), but the worker it talks
// to has to be constructed from a URL inside this app's own source tree for
// Vite to emit a worker chunk — so the app supplies the factory.
setOpfsWorkerFactory(() => new Worker(new URL('./opfsWorker.ts', import.meta.url), { type: 'module' }))

export type DownloadStatus =
  | 'preparing' | 'downloading' | 'waiting' | 'paused' | 'saving' | 'done' | 'error'

export interface PeerInfo {
  type: string
  addr: string
  speedBytesPerSec: number
}

export interface DownloadEntry {
  path: string
  name: string
  /** Which mount `path` resolves in; undefined means the default mount. */
  mountId?: number
  status: DownloadStatus
  message?: string
  progress: number
  downloaded: number
  length: number
  speedBytesPerSec: number
  etaMs: number
  numPeers: number
  infoHash?: string
  elapsedMs: number
  peers: PeerInfo[]
  canPause: boolean
  paused: boolean
  /** Whether track() has run at least once — distinguishes an early add-failure from a mid-transfer one. */
  started: boolean
}

type ApiFetch = (pathname: string, init?: RequestInit) => Promise<Response>

interface SavedDownload {
  path: string
  name: string
  mountId?: number
  paused?: boolean
  infoHash?: string
  lastActiveAt: number
  pendingCleanup?: boolean
}

const STALE_DOWNLOAD_MS = 14 * 24 * 60 * 60 * 1000
const TOUCH_INTERVAL_MS = 30_000
// Grace period after the patched file iterator reports every decrypted byte
// has drained (see transferDrainCallbacks in browserCrypto.ts) — the real
// completion signal for a save with no other one, giving the OS/browser a
// moment to finish flushing the last bytes to disk before pieces are
// reclaimed. This must be measured from *decrypted* drain, not just "every
// piece read back out of the store": store reads happen before this app's
// per-chunk AES-CTR decrypt, so on a large/slow save "store reads done" can
// land well before "decrypted bytes actually reached the browser". Using the
// store-read signal for this once caused exactly that: cleanup destroyed the
// torrent (removing it from client.torrents) while the streamed save was
// still draining, and a later request for it found no torrent and got
// WebTorrent's own 404 page instead of file bytes — surfacing as a real 404
// page navigation on the slower/heavier-crypto-cost end of that gap.
//
// This grace period is itself scaled by file size for the same reason the
// safety net below is: a flat window assumes "finish flushing to disk" is a
// negligible, size-independent cost, which held for small test files but
// not for a large one on a browser/OS with a slower streamed-download
// pipeline — Safari's in particular — where the flush lagging the drain
// signal by more than a flat ~15s on a big file reproduced the exact same
// 404 the drain signal was added to fix in the first place.
const MIN_POST_READ_CLEANUP_DELAY_MS = 15_000
const ASSUMED_MIN_FLUSH_THROUGHPUT_BYTES_PER_SEC = 4 * 1024 * 1024 // 4 MB/s
const POST_READ_CLEANUP_SAFETY_FACTOR = 3

function postReadCleanupDelayMs (fileLength: number): number {
  const estimated = (fileLength / ASSUMED_MIN_FLUSH_THROUGHPUT_BYTES_PER_SEC) * 1000 * POST_READ_CLEANUP_SAFETY_FACTOR
  return Math.max(MIN_POST_READ_CLEANUP_DELAY_MS, estimated)
}

// Safety-net fallback only, for when the drain signal never fires at all
// (an error mid-stream, an abandoned tab, or some other genuine failure) —
// NOT a bound on how long a legitimate save can take. Every chunk of a
// streamed save goes through an async AES-CTR decrypt plus a
// structured-clone postMessage round trip to the service worker (see
// transferDrainCallbacks in browserCrypto.ts and BrowserServer.wrapRequest
// in webtorrent's worker-server.js) — real per-chunk overhead that scales
// with file size, not a fixed cost. A flat ceiling here once assumed that
// overhead was negligible "regardless of file size"; for a large enough
// file (an overnight download) it wasn't, and this timer firing early
// destroyed the torrent while a still-legitimately-in-progress save was
// streaming, producing the same 404 the drain signal was added to fix.
// Scaled by file size below instead of a fixed number, so a bigger file
// gets a proportionally bigger window — the drain signal above is what
// drives normal cleanup; this only guards against genuinely stuck
// transfers, so erring generous here costs nothing but a slower reclaim
// in that already-rare failure case.
const MIN_PENDING_CLEANUP_DELAY_MS = 30 * 60_000
// Deliberately pessimistic sustained-throughput floor for the whole
// decrypt-and-relay pipeline, used only to size the safety net above — real
// throughput is normally much higher, but a slow device/browser combined
// with the per-chunk crypto + postMessage overhead could plausibly sink
// this low on a very large file, and the safety net has to stay clear of
// that worst case, not the typical one.
const ASSUMED_MIN_DRAIN_THROUGHPUT_BYTES_PER_SEC = 2 * 1024 * 1024 // 2 MB/s
const PENDING_CLEANUP_SAFETY_FACTOR = 3

function pendingCleanupSafetyNetMs (fileLength: number): number {
  const estimated = (fileLength / ASSUMED_MIN_DRAIN_THROUGHPUT_BYTES_PER_SEC) * 1000 * PENDING_CLEANUP_SAFETY_FACTOR
  return Math.max(MIN_PENDING_CLEANUP_DELAY_MS, estimated)
}

function savedDownloads (): SavedDownload[] {
  try {
    return JSON.parse(localStorage.getItem('p2f-downloads') ?? '[]') as SavedDownload[]
  } catch {
    return []
  }
}

function persistDownload (entry: SavedDownload): void {
  const list = savedDownloads().filter(d => d.path !== entry.path)
  list.push(entry)
  localStorage.setItem('p2f-downloads', JSON.stringify(list))
}

function touchDownload (path: string, patch: Partial<SavedDownload> = {}): void {
  const existing = savedDownloads().find(d => d.path === path)
  if (!existing) return
  persistDownload({ ...existing, ...patch, lastActiveAt: Date.now() })
}

function forgetDownload (path: string): void {
  localStorage.setItem('p2f-downloads', JSON.stringify(savedDownloads().filter(d => d.path !== path)))
}

function clickDownloadLink (href: string, filename?: string): void {
  const a = document.createElement('a')
  a.href = href
  if (filename) a.download = filename
  document.body.append(a)
  a.click()
  a.remove()
}

/** Requests to the server at the same time, for one download. */
const WEB_CONNECTIONS = 8

interface Tracked {
  torrent: WTTorrent
  webseed: WebSeed
  finished: boolean
  tick: ReturnType<typeof setInterval>
  startedAt: number
  lastWebseedRetry: number
  lastTouch: number
  smoothedSpeed: number
}

function blankEntry (path: string, name: string, mountId?: number): DownloadEntry {
  return {
    path,
    name,
    mountId,
    status: 'preparing',
    progress: 0,
    downloaded: 0,
    length: 0,
    speedBytesPerSec: 0,
    etaMs: Infinity,
    numPeers: 0,
    elapsedMs: 0,
    peers: [],
    canPause: false,
    paused: false,
    started: false
  }
}

export class DownloadManager {
  private readonly client: InstanceType<typeof window.WebTorrent>
  private streamServer: WTServer | null = null
  private readonly entries = new Map<string, DownloadEntry>()
  private readonly tracked = new Map<string, Tracked>()
  private readonly listeners = new Set<() => void>()
  private snapshot: DownloadEntry[] = []
  private restored = false
  // Stashed from the most recent start() call so completeSave() can record
  // download history without every intermediate method having to thread an
  // apiFetch parameter through just for this — there's only ever one, reused
  // across the app (see App.tsx).
  private apiFetch: ApiFetch | null = null

  constructor (onClientError: (msg: string) => void) {
    // No STUN/TURN: both peers sit on the same VPN, host candidates are enough.
    this.client = new window.WebTorrent({ tracker: { rtcConfig: { iceServers: [] } } })
    this.client.on('error', (err: unknown) => onClientError(errMessage(err)))
    this.registerServiceWorker()
  }

  // Streamed saving: WebTorrent's own service worker pipes a file's data
  // straight from its chunk store to the browser's native download mechanism
  // (Content-Disposition: attachment), so a completed download never has to
  // be materialized as one in-memory Blob first — the fix for OOM on huge
  // files and for Safari's much smaller Blob size limit. This needs a secure
  // context; on plain HTTP we fall back to a chunked Blob (see saveFile).
  private registerServiceWorker (): void {
    if (!(window.isSecureContext && 'serviceWorker' in navigator)) return
    navigator.serviceWorker.register('/sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then(async registration => {
        // .ready only means *a* worker is active for this scope — on this
        // page's first-ever visit that worker still needs a moment to
        // actually take control of the open page. Wait for that before
        // trusting streamed saves, or the first stream request 404s.
        if (!navigator.serviceWorker.controller) {
          await new Promise<void>(resolve => {
            navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true })
          })
        }
        this.streamServer = this.client.createServer({ controller: registration }, 'browser')
        this.streamServer.listen(0, () => {})
      })
      .catch((err: unknown) => {
        console.warn('streamed downloads unavailable, falling back to in-memory saves:', err)
      })
  }

  subscribe (cb: () => void): () => void {
    this.listeners.add(cb)
    return () => { this.listeners.delete(cb) }
  }

  getSnapshot (): DownloadEntry[] {
    return this.snapshot
  }

  private notify (): void {
    this.snapshot = [...this.entries.values()]
    for (const cb of this.listeners) cb()
  }

  private setEntry (path: string, patch: Partial<DownloadEntry>): void {
    const existing = this.entries.get(path)
    if (!existing) return
    this.entries.set(path, { ...existing, ...patch })
    this.notify()
  }

  /**
   * Runs once, the first time the browser view is shown: reap stale/orphaned
   * OPFS stores, then re-add every saved download so refreshed/reopened tabs
   * pick their transfers back up.
   */
  async init (apiFetch: ApiFetch): Promise<void> {
    if (this.restored) return
    this.restored = true
    await this.reconcile()
    for (const saved of savedDownloads()) {
      void this.start(saved.path, saved.name, apiFetch, { startPaused: saved.paused ?? false, mountId: saved.mountId })
    }
  }

  private async reconcile (): Promise<void> {
    const list = savedDownloads()
    const now = Date.now()
    const keep: SavedDownload[] = []
    const reap = new Set<string>()

    for (const entry of list) {
      const abandoned = now - entry.lastActiveAt > STALE_DOWNLOAD_MS
      if (entry.pendingCleanup || abandoned) {
        if (entry.infoHash) reap.add(entry.infoHash)
        continue
      }
      keep.push(entry)
    }
    if (keep.length !== list.length) {
      localStorage.setItem('p2f-downloads', JSON.stringify(keep))
    }

    const trackedHashes = new Set(keep.map(e => e.infoHash).filter((h): h is string => Boolean(h)))
    for (const key of await OpfsChunkStore.listKeys()) {
      if (!trackedHashes.has(key)) reap.add(key)
    }
    await Promise.all([...reap].map(key => OpfsChunkStore.remove(key)))
  }

  /**
   * `mountId` (undefined for the default mount) is stashed on the entry and
   * persisted with it so a resumed/restored download re-requests torrent
   * metadata from the same mount it started in. Entries are still keyed by
   * `entryPath` alone, not `(mountId, entryPath)` — on a multi-mount server
   * two simultaneous downloads that happen to share the exact same relative
   * path in different mounts would collide in this map, same as download
   * history isn't mount-scoped either. An acceptable, narrow limitation for
   * a self-hosted tool rather than a full path/mount composite key.
   */
  async start (
    entryPath: string,
    name: string,
    apiFetch: ApiFetch,
    { startPaused = false, mountId }: { startPaused?: boolean, mountId?: number } = {}
  ): Promise<void> {
    const existing = this.entries.get(entryPath)
    if (existing) {
      // still active: no-op, same as before. Finished (done/error): clicking
      // Download again re-queues it instead of requiring a manual Clear first.
      if (existing.status !== 'done' && existing.status !== 'error') return
      await this.restartAndWait(entryPath)
    }
    this.apiFetch = apiFetch
    this.entries.set(entryPath, blankEntry(entryPath, name, mountId))
    this.notify()

    try {
      // ECDH key wrap (fresh ephemeral keypair per download) so the
      // transfer key below never crosses the wire in the clear — see
      // src/server/keyExchange.ts and packages/shared/src/browserCrypto.ts.
      const serverPublicKey = await getServerEcdhPublicKey(async () => {
        const res = await apiFetch('/api/info')
        return await res.json() as { ecdhPublicKey: string }
      })
      const keys = await createDownloadKeys(rawKeyToBase64(serverPublicKey))

      // The server hashes the file on first request — minutes for a large
      // file, hence the "preparing" state. p2f-lib waits it out (the server
      // answers 202 with progress) and retries drops. Re-fetched on every
      // start so restored downloads get fresh transfer tokens (the infohash —
      // and with it the OPFS piece store — stays the same for unchanged files).
      const meta = await fetchTorrentMeta(
        async (pathAndQuery, signal) => await apiFetch(pathAndQuery, { signal }).catch(responseFromError),
        { path: entryPath, ck: keys.clientPublicKeyBase64, mount: mountId }
      )
      const torrentFile = Uint8Array.from(atob(meta.torrentBase64), c => c.charCodeAt(0))
      persistDownload({
        path: entryPath, name, mountId, paused: startPaused,
        infoHash: meta.infoHash, lastActiveAt: Date.now()
      })
      this.setEntry(entryPath, { infoHash: meta.infoHash, length: meta.length })

      // The wire carries AES-256-CTR ciphertext (see cipherCache.ts /
      // torrents.ts server-side) — register the key so the patched File
      // iterator (below) can decrypt transparently once a torrent comes back.
      const transfer = keys.unwrap(meta.encKeyWrapped)
      keys.dispose()
      transferKeys.set(meta.infoHash, {
        key: await importCtrKey(transfer.key),
        iv: transfer.iv
      })
      transfer.key.fill(0)

      this.client.add(torrentFile, {
        // more parallel webseed connections: smoother, higher throughput
        maxWebConns: WEB_CONNECTIONS,
        // persist verified pieces so a refreshed tab resumes, not restarts
        ...(opfsAvailable() ? { store: OpfsChunkStore } : {})
      }, torrent => {
        if (torrent.files[0]) ensureFileDecryptionPatched(torrent.files[0])
        const webseed = createWebSeed(torrent, {
          connections: WEB_CONNECTIONS,
          url: meta.webseed,
          // Its transfer token expires after some hours, however long the
          // download takes.
          refreshUrl: async () => {
            const freshKeys = await createDownloadKeys(rawKeyToBase64(serverPublicKey))
            try {
              const fresh = await fetchTorrentMeta(
                async (pathAndQuery, signal) => await apiFetch(pathAndQuery, { signal }).catch(responseFromError),
                { path: entryPath, ck: freshKeys.clientPublicKeyBase64, mount: mountId }
              )
              if (fresh.infoHash !== meta.infoHash) throw new Error('the file changed on the server')
              return fresh.webseed
            } finally {
              freshKeys.dispose()
            }
          }
        })
        this.track(torrent, webseed, entryPath, startPaused)
      })
    } catch (err) {
      this.setEntry(entryPath, { status: 'error', message: `failed: ${errMessage(err)}` })
    }
  }

  private pauseTorrent (torrent: WTTorrent, webseed: WebSeed): void {
    torrent.pause() // stop new peer connections
    webseed.detach()
    // ...and drop live ones, so paused really means zero bandwidth
    for (const wire of [...torrent.wires]) {
      try { wire.destroy() } catch { /* already gone */ }
    }
  }

  private track (torrent: WTTorrent, webseed: WebSeed, entryPath: string, startPaused: boolean): void {
    const t: Tracked = {
      torrent, webseed, finished: false,
      tick: undefined as unknown as ReturnType<typeof setInterval>,
      startedAt: Date.now(), lastWebseedRetry: 0, lastTouch: 0, smoothedSpeed: 0
    }
    this.tracked.set(entryPath, t)

    if (startPaused) {
      this.pauseTorrent(torrent, webseed)
      this.setEntry(entryPath, { status: 'paused', paused: true, canPause: true, started: true })
    } else {
      this.setEntry(entryPath, { status: 'downloading', paused: false, canPause: true, started: true })
    }

    t.tick = setInterval(() => {
      if (t.finished || torrent.destroyed) { clearInterval(t.tick); return }

      const peers: PeerInfo[] = torrent.wires.map(wire => ({
        type: wire.type === 'webSeed' ? 'webseed' : wire.type,
        addr: wire.remoteAddress
          ? `${wire.remoteAddress}${wire.remotePort ? ':' + wire.remotePort : ''}`
          : wire.type === 'webSeed' ? 'server' : 'address unavailable',
        speedBytesPerSec: webseed.speed(wire)
      }))
      const elapsedMs = Date.now() - t.startedAt

      if (torrent.paused) {
        t.smoothedSpeed = 0
        this.setEntry(entryPath, {
          progress: torrent.progress, downloaded: torrent.downloaded, length: torrent.length,
          speedBytesPerSec: 0, etaMs: Infinity, numPeers: torrent.numPeers, elapsedMs, peers
        })
        return
      }

      // exponential smoothing keeps the displayed speed from jumping around
      const speed = peers.reduce((sum, p) => sum + p.speedBytesPerSec, 0)
      t.smoothedSpeed = t.smoothedSpeed === 0
        ? speed
        : t.smoothedSpeed * 0.7 + speed * 0.3
      const eta = t.smoothedSpeed > 0
        ? (torrent.length - torrent.downloaded) / t.smoothedSpeed * 1000
        : Infinity

      this.setEntry(entryPath, {
        status: torrent.numPeers === 0 ? 'waiting' : 'downloading',
        progress: torrent.progress, downloaded: torrent.downloaded, length: torrent.length,
        speedBytesPerSec: t.smoothedSpeed, etaMs: eta, numPeers: torrent.numPeers, elapsedMs, peers
      })

      if (Date.now() - t.lastTouch > TOUCH_INTERVAL_MS) {
        t.lastTouch = Date.now()
        touchDownload(entryPath)
      }

      // Resume watchdog. The WebRTC path re-establishes itself via tracker
      // re-announce; the webseed connection is not re-added by WebTorrent
      // after it dies, so re-attach it (also when there are other peers).
      if (Date.now() - t.lastWebseedRetry > 5000) {
        t.lastWebseedRetry = Date.now()
        webseed.attach()
      }
    }, 500)

    torrent.on('done', () => {
      if (t.finished) return
      t.finished = true
      clearInterval(t.tick)
      this.setEntry(entryPath, { canPause: false })
      void this.saveFile(torrent, entryPath)
    })

    torrent.on('error', (err: unknown) => {
      clearInterval(t.tick)
      this.setEntry(entryPath, { status: 'error', message: `failed: ${errMessage(err)}` })
    })
  }

  togglePause (path: string): void {
    const t = this.tracked.get(path)
    if (!t || t.finished || t.torrent.destroyed) return
    if (t.torrent.paused) {
      t.torrent.resume()
      t.lastWebseedRetry = 0 // let the watchdog re-attach the webseed right away
      this.setEntry(path, { status: 'downloading', paused: false })
      touchDownload(path, { paused: false })
    } else {
      this.pauseTorrent(t.torrent, t.webseed)
      this.setEntry(path, { status: 'paused', paused: true })
      touchDownload(path, { paused: true })
    }
  }

  /**
   * Force-destroys a previously finished (done/error) download's torrent so
   * it can be safely re-added, and waits for that teardown to fully finish —
   * not just for destroy() to be *called*. Store teardown (an OPFS directory
   * removal, via a worker) is asynchronous, so re-adding the same infoHash
   * before this resolves would race the old store's in-flight directory
   * removal against the new download's piece writes into that same
   * directory. This has to check torrent.destroyed, not our own t.finished —
   * t.finished is already true the moment a download reaches 'done' (see
   * track()), long before completeSave() actually destroys the torrent, so a
   * guard on t.finished would skip destroying it here. WebTorrent then treats
   * the re-add as a duplicate infoHash and hands back the *same*, already-
   * completed torrent object instead of downloading again — 'done' has
   * already fired once on it and never fires again for a newly attached
   * listener, so the UI gets stuck at 100%/downloading forever.
   *
   * Only used for an explicit restart. cancel() below intentionally does NOT
   * do this for an already-finished download — forcing an immediate destroy
   * there would reintroduce the large-file truncation bug (#38/#39): a
   * service-worker-streamed save has no completion signal of its own, so its
   * store is kept alive on a real-completion timer even after the UI already
   * shows 'done'. A restart is a deliberate user action that supersedes that
   * old save, so overriding it here is correct specifically for this path.
   */
  private restartAndWait (path: string): Promise<void> {
    const t = this.tracked.get(path)
    let destroyed: Promise<void> = Promise.resolve()
    if (t) {
      t.finished = true
      clearInterval(t.tick)
      transferKeys.delete(t.torrent.infoHash)
      if (!t.torrent.destroyed) {
        destroyed = new Promise(resolve => {
          t.torrent.destroy({ destroyStore: true }, () => resolve()) // free bandwidth AND stored pieces
        })
      }
    }
    forgetDownload(path)
    this.tracked.delete(path)
    this.entries.delete(path)
    this.notify()
    return destroyed
  }

  cancel (path: string): void {
    const t = this.tracked.get(path)
    if (t && !t.finished) {
      t.finished = true
      clearInterval(t.tick)
      transferKeys.delete(t.torrent.infoHash)
      t.torrent.destroy({ destroyStore: true }) // free bandwidth AND stored pieces
    }
    forgetDownload(path)
    this.tracked.delete(path)
    this.entries.delete(path)
    this.notify()
  }

  /**
   * Three ways to get a completed download onto disk, tried in order of how
   * little memory they use — none but the last builds a single in-memory
   * Blob sized to the whole file:
   *
   *  1. File System Access API: streams straight from the OPFS piece store
   *     to the chosen file with a small, bounded memory footprint, and gives
   *     a real completion promise — safe to reclaim the piece store the
   *     instant it resolves.
   *  2. WebTorrent's own service worker + an `<a>` click: streams to the
   *     browser's native download with no Blob ever created (this is what
   *     actually fixes Safari, whose Blob size limit is the reason a whole
   *     download can OOM there). There is no JS-visible "finished" signal
   *     for an anchor-triggered download, so the torrent itself is torn down
   *     after a grace period instead of immediately.
   *  3. Both of the above need a secure context; on plain HTTP a Blob is the
   *     only remaining option, built from the file's individual chunks
   *     (skips the extra full-size copy `file.blob()` does internally, but
   *     the memory footprint is still proportional to the file size).
   *
   * All three drain the OPFS piece store as they read (see startDraining):
   * every piece is deleted the moment the save's sequential, single-pass read
   * moves past it, so disk use falls as the output file grows instead of the
   * two full copies a hold-everything-until-done save needs.
   */
  private async saveFile (torrent: WTTorrent, entryPath: string): Promise<void> {
    this.setEntry(entryPath, { status: 'saving' })
    try {
      const file = torrent.files[0]
      if (!file) throw new Error('torrent has no files')

      if (window.showSaveFilePicker) {
        console.debug('[p2f] save tier 1: File System Access API')
        const handle = await window.showSaveFilePicker({ suggestedName: file.name })
        const writable = await handle.createWritable()
        // Drain only once the picker has actually produced a writable: a
        // dismissed save-as dialog throws above, leaving the pieces intact so
        // a reload can offer the finished download again.
        OpfsChunkStore.startDrainingFor(torrent.infoHash)
        await file.stream().pipeTo(writable)
        this.completeSave(torrent, entryPath, true)
      } else if (this.streamServer) {
        console.debug('[p2f] save tier 2: service worker stream, url =', file.streamURL)
        OpfsChunkStore.startDrainingFor(torrent.infoHash)
        // No `download` attribute here: the service worker's response
        // already carries Content-Disposition: attachment, so setting the
        // HTML attribute too makes Chromium cancel the download outright —
        // two competing "force download" signals on the same navigation.
        clickDownloadLink(file.streamURL)
        this.completeSave(torrent, entryPath, false)
      } else {
        console.debug('[p2f] save tier 3: chunked blob fallback')
        OpfsChunkStore.startDrainingFor(torrent.infoHash)
        const chunks: Uint8Array<ArrayBuffer>[] = []
        for await (const chunk of file) chunks.push(chunk as Uint8Array<ArrayBuffer>)
        const url = URL.createObjectURL(new Blob(chunks, { type: file.type }))
        // blob: URLs carry no headers at all, so this one does need `download`.
        clickDownloadLink(url, file.name)
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
        this.completeSave(torrent, entryPath, true)
      }
    } catch (err) {
      // The torrent is left intact on failure so a reload picks the
      // already-complete download back up. Its OPFS pieces only survive if the
      // save failed *before* the read started (e.g. the save-as picker was
      // dismissed, the common cancellation case) — once draining is on, a
      // failure partway through has already freed everything the read passed,
      // and the download has to be fetched again. That is the deliberate
      // trade for not needing room for two full copies of the file.
      this.setEntry(entryPath, { status: 'error', message: `save failed: ${errMessage(err)}` })
    }
  }

  private recordHistory (entryPath: string): void {
    const entry = this.entries.get(entryPath)
    const apiFetch = this.apiFetch
    if (!entry || !apiFetch) return
    // Best-effort: history is a convenience list, not load-bearing for the
    // download itself, so a failure here doesn't surface as a save error.
    // Fired right as this download's own WebSeed connections and the
    // tracker WebSocket are winding down, which can trip a transient
    // per-origin connection-pool error in some browsers — one retry after a
    // short delay clears that without needing to touch the connection
    // count itself.
    const post = (): Promise<Response> => apiFetch('/api/downloads/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: entryPath, name: entry.name, length: entry.length,
        infoHash: entry.infoHash, durationMs: entry.elapsedMs
      })
    })
    void post().catch(async () => {
      await new Promise(resolve => setTimeout(resolve, 800))
      await post()
    }).catch(() => {})
  }

  private completeSave (torrent: WTTorrent, entryPath: string, immediateCleanup: boolean): void {
    this.setEntry(entryPath, { status: 'done', progress: 1 })
    this.recordHistory(entryPath)
    if (immediateCleanup) {
      forgetDownload(entryPath)
      transferKeys.delete(torrent.infoHash)
      torrent.destroy({ destroyStore: true })
      return
    }
    touchDownload(entryPath, { pendingCleanup: true })

    let cleaned = false
    let safetyNet: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      clearTimeout(safetyNet)
      transferDrainCallbacks.delete(torrent.infoHash)
      if (!torrent.destroyed) torrent.destroy({ destroyStore: true })
      transferKeys.delete(torrent.infoHash)
      forgetDownload(entryPath)
    }

    // The service-worker-streamed save (the no-completion-signal path this
    // branch handles) has no JS-visible "finished" event of its own —
    // previously this torrent was torn down on a flat 2-minute timer
    // regardless of file size, which for a large/slow download destroyed the
    // remaining pieces (and broke the still-in-flight stream, which Safari
    // surfaces as a "stopped" download, or worse a 404 if the torrent itself
    // was already destroyed) well before the browser had actually finished
    // saving it. Draining (see saveFile) reclaims each piece as the stream
    // passes it, so what this timer still guards is the torrent object and
    // the tail end of the read, not the bulk of the disk space.
    //
    // The real completion signal used here is the *decrypted* file
    // iterator's own drain (see ensureFileDecryptionPatched/
    // transferDrainCallbacks in browserCrypto.ts) — not just "every piece
    // read back out of the store". Store reads happen before the per-chunk
    // AES-CTR decrypt this app inserts into the stream; on a large file, or
    // a browser/device with slower crypto.subtle throughput, "every piece
    // read from the store" can be reached well before "every decrypted byte
    // has actually reached the browser's download manager" — exactly the gap
    // that made a store-read-based signal an unreliable proxy for real
    // completion once decryption sat in the middle of this pipe.
    transferDrainCallbacks.set(torrent.infoHash, () => {
      transferDrainCallbacks.delete(torrent.infoHash)
      setTimeout(cleanup, postReadCleanupDelayMs(torrent.length))
    })
    safetyNet = setTimeout(cleanup, pendingCleanupSafetyNetMs(torrent.length))
  }
}
