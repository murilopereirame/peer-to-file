/**
 * Makes WebTorrent's web seed (the HTTP connection to the server) fast on a
 * slow or unreliable line. WebTorrent itself
 *
 *  - picks the number of parallel requests from the speed of the last seconds.
 *    A piece is up to 8 MiB and only counts once it is complete, so on a slow
 *    line, or after a stall, that is one request at a time, and it stays there;
 *  - drops a piece that takes more than 60 s, with every byte of it. A slow
 *    line then never completes one;
 *  - keeps asking with the URL it was given, whose transfer token expires.
 *
 * `createWebSeed` replaces those three parts for a torrent: always
 * `connections` requests at a time, a timeout only for silence with a retry
 * from the byte it stopped at (also after a pause), and a new URL when the
 * server refuses the old one. WebTorrent has no options for this, so it
 * changes the objects of its connection (see test/webseed.test.ts).
 */

/** Without a single byte for this long, a request is started again. */
const IDLE_MS = 15_000
/** Failures in a row, without a byte in between, before WebTorrent hears of it
 * (it then tries the piece again by itself after 10 s). */
const MAX_FAILURES = 5
const RETRY_MAX_MS = 8_000
/** Not more often than this, however many requests are refused. */
const REFRESH_MIN_MS = 10_000
const SPEED_WINDOW_MS = 5_000

type HttpRequestDone = (err: Error | null, data?: Uint8Array) => void

export interface SeedWire {
  type?: string
  destroyed?: boolean
  downloaded?: number
  downloadSpeed: (bytes?: number) => number
}

/** WebTorrent's WebConn: the side of a web seed that does the HTTP requests. */
interface WebConn {
  httpRequest: (pieceIndex: number, offset: number, length: number, cb: HttpRequestDone) => void
  once: (event: 'close', cb: () => void) => void
}

export interface SeedTorrent {
  pieceLength: number
  paused: boolean
  wires: SeedWire[]
  on: (event: 'wire', cb: (wire: SeedWire) => void) => void
  addWebSeed: (url: string) => void
  removePeer: (id: string) => void
}

export interface WebSeedOptions {
  /** Requests at the same time; the same as the torrent's maxWebConns. */
  connections: number
  url: string
  /** Asks the server for the web seed URL again. */
  refreshUrl: () => Promise<string>
  /** For tests. */
  idleMs?: number
}

export interface WebSeed {
  /** Connects to the server, unless the torrent is paused or already is.
   * WebTorrent does not add a web seed again after it is gone, so call this
   * from time to time. */
  attach: () => void
  /** Closes the connection, for a pause. */
  detach: () => void
  /** Bytes per second of a connection now. The web seed's bytes count as they
   * arrive, not a whole piece at a time. */
  speed: (wire: SeedWire) => number
}

class HttpStatusError extends Error {
  readonly status: number
  constructor (status: number) {
    super(`server answered HTTP ${status} to a range request`)
    this.status = status
  }
}

function createMeter (): { add: (bytes: number) => void, speed: () => number } {
  const started = Date.now()
  let samples: Array<{ at: number, bytes: number }> = []
  return {
    add: (bytes) => {
      const now = Date.now()
      const last = samples[samples.length - 1]
      if (last && now - last.at < 100) last.bytes += bytes
      else samples.push({ at: now, bytes })
      if (samples.length > 200) samples = samples.filter(s => now - s.at < SPEED_WINDOW_MS)
    },
    speed: () => {
      const now = Date.now()
      samples = samples.filter(s => now - s.at < SPEED_WINDOW_MS)
      const span = Math.max(1000, Math.min(SPEED_WINDOW_MS, now - started))
      return samples.reduce((sum, s) => sum + s.bytes, 0) * 1000 / span
    }
  }
}

async function sleep (ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>(resolve => {
    const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
  })
}

/** Fetches start..end (inclusive) into `out` from `got` on, and returns how
 * far it came; `failed` is why it stopped early. */
async function fetchInto (
  out: Uint8Array, got: number, url: string, start: number, end: number, idleMs: number,
  stop: AbortSignal, onBytes: (n: number) => void
): Promise<{ got: number, failed?: unknown }> {
  const abort = new AbortController()
  const onStop = (): void => { abort.abort(stop.reason) }
  stop.addEventListener('abort', onStop, { once: true })
  if (stop.aborted) onStop()
  let idle: ReturnType<typeof setTimeout> | undefined
  const alive = (): void => {
    clearTimeout(idle)
    idle = setTimeout(() => { abort.abort(new Error('the connection is stuck')) }, idleMs)
  }
  try {
    alive()
    const res = await fetch(url, {
      cache: 'no-store', headers: { Range: `bytes=${start + got}-${end}` }, signal: abort.signal
    })
    if (res.status !== 206 || !res.body) {
      await res.body?.cancel().catch(() => {})
      throw new HttpStatusError(res.status)
    }
    const reader = res.body.getReader()
    while (got < out.length) {
      alive()
      const { done, value } = await reader.read()
      if (done) throw new Error('the connection was closed early')
      if (value.length > out.length - got) throw new Error('the server sent more than was asked for')
      out.set(value, got)
      got += value.length
      onBytes(value.length)
    }
    // Reads the end of the body, so the connection can be used again.
    await reader.read().catch(() => {})
    return { got }
  } catch (failed) {
    abort.abort()
    return { got, failed }
  } finally {
    clearTimeout(idle)
    stop.removeEventListener('abort', onStop)
  }
}

export function createWebSeed (torrent: SeedTorrent, opts: WebSeedOptions): WebSeed {
  const idleMs = opts.idleMs ?? IDLE_MS
  const meter = createMeter()
  // Pieces that were cut off, by their offset: the next try goes on from there.
  const partial = new Map<number, { out: Uint8Array, got: number }>()
  const tuned = new WeakSet<WebConn>()
  let url = opts.url
  let refreshing: Promise<void> | null = null
  let refreshedAt = 0

  // One refresh for all the requests that are refused together.
  const refresh = async (refused: string): Promise<void> => {
    if (url !== refused) return
    if (!refreshing) {
      if (Date.now() - refreshedAt < REFRESH_MIN_MS) return
      refreshedAt = Date.now()
      refreshing = opts.refreshUrl()
        .then(fresh => { url = fresh }, err => { console.warn('[p2f] could not renew the download link:', err) })
        .finally(() => { refreshing = null })
    }
    await refreshing
  }

  const fetchRange = async (start: number, length: number, closed: AbortSignal): Promise<Uint8Array> => {
    const kept = partial.get(start)
    partial.delete(start)
    const out = kept?.out.length === length ? kept.out : new Uint8Array(length)
    let got = kept?.out.length === length ? kept.got : 0
    const keep = (): void => {
      if (got === 0) return
      partial.set(start, { out, got })
      if (partial.size > opts.connections) partial.delete(partial.keys().next().value!)
    }
    for (let failures = 0; ;) {
      const used = url
      const before = got
      const result = await fetchInto(out, got, used, start, start + length - 1, idleMs, closed, meter.add)
      got = result.got
      if (result.failed === undefined) return out
      failures = got > before ? 1 : failures + 1
      if (closed.aborted || failures >= MAX_FAILURES) { keep(); throw result.failed }
      const status = result.failed instanceof HttpStatusError ? result.failed.status : 0
      if (status === 401 || status === 403) {
        await refresh(used)
        if (url !== used) continue
      }
      await sleep(Math.min(500 * 2 ** (failures - 1), RETRY_MAX_MS), closed)
    }
  }

  const tuneConn = (conn: WebConn): void => {
    tuned.add(conn)
    const closed = new AbortController()
    conn.once('close', () => { closed.abort() })
    conn.httpRequest = (pieceIndex, offset, length, cb) => {
      fetchRange(pieceIndex * torrent.pieceLength + offset, length, closed.signal).then(
        data => { if (!closed.signal.aborted) cb(null, data) },
        (err: unknown) => { if (!closed.signal.aborted) cb(err instanceof Error ? err : new Error(String(err))) })
    }
  }

  const tuneWire = (wire: SeedWire): void => {
    if (wire.type !== 'webSeed') return
    // WebTorrent asks for 1 + speed / pieceLength pieces, up to maxWebConns...
    const measure = wire.downloadSpeed.bind(wire)
    const enough = 2 * opts.connections * torrent.pieceLength
    wire.downloadSpeed = (bytes?: number) => Math.max(measure(bytes), enough)
    // ...but only one before it has received anything.
    wire.downloaded ||= 1
  }
  const tuneConns = (): void => {
    const peers = (torrent as unknown as { _peers: Map<string, { type?: string, conn?: WebConn }> })._peers
    for (const { type, conn } of peers.values()) {
      if (type === 'webSeed' && conn && !tuned.has(conn)) tuneConn(conn)
    }
  }
  const detach = (): void => {
    // A dead connection can stay in the peer table, and addWebSeed then does
    // nothing. The first URL stays the id, whatever URL is used by now.
    try { torrent.removePeer(opts.url) } catch { /* not present */ }
  }

  torrent.wires.forEach(tuneWire)
  torrent.on('wire', tuneWire)
  // The .torrent names the web seed too, so WebTorrent may have connected.
  tuneConns()

  return {
    attach: () => {
      if (torrent.paused || torrent.wires.some(w => w.type === 'webSeed' && !w.destroyed)) return
      detach()
      torrent.addWebSeed(opts.url)
      tuneConns()
    },
    detach,
    speed: (wire) => wire.type === 'webSeed' ? meter.speed() : wire.downloadSpeed()
  }
}
