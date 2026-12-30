// The apps' web seed connection (packages/shared/src/webSeed.ts) in the real
// WebTorrent, against a server that drops, stalls and refuses requests.
import { test, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import createTorrent from 'create-torrent'
// @ts-expect-error no types
import MemoryChunkStore from 'memory-chunk-store'
import WebTorrent from 'webtorrent'
import { createWebSeed, type SeedTorrent, type WebSeed } from '../packages/shared/src/webSeed.ts'

const PIECE = 256 * 1024
const PIECES = 24
const content = crypto.randomBytes(PIECE * PIECES - 100)

interface Torrent extends SeedTorrent {
  downloaded: number
  done: boolean
  on: (event: string, cb: (arg: never) => void) => void
  pause: () => void
  resume: () => void
}
type Handler = (req: { token: string, start: number, end: number, nth: number }, res: http.ServerResponse) => void | Promise<void>

let server: http.Server
let handler: Handler
let nth = 0
let open = 0
let peak = 0
let sent = 0
let client: { add: (t: Uint8Array, o: object, cb: (t: Torrent) => void) => void, destroy: (cb: () => void) => void }

before(async () => {
  server = http.createServer((req, res) => {
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '')!
    peak = Math.max(peak, ++open)
    res.on('close', () => { open-- })
    void handler({ token: new URL(req.url!, 'http://x').searchParams.get('t')!, start: Number(start), end: Number(end), nth: nth++ }, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
})
after(() => { server.closeAllConnections(); server.close() })
beforeEach(() => {
  nth = open = peak = sent = 0
  client = new WebTorrent({ dht: false, lsd: false, utp: false, tracker: false } as object) as unknown as typeof client
})
afterEach(async () => { await new Promise<void>(resolve => client.destroy(resolve)) })

const seedUrl = (token: string): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}/f?t=${token}`

function send (res: http.ServerResponse, start: number, end: number, bytes = end - start + 1): void {
  if (!res.headersSent) res.writeHead(206, { 'Content-Length': end - start + 1 })
  sent += bytes
  res.write(content.subarray(start, start + bytes))
}

async function add (opts: { urlList?: string[], refreshUrl?: () => Promise<string> } = {}): Promise<{ torrent: Torrent, seed: WebSeed, done: Promise<void> }> {
  const file = await new Promise<Uint8Array>((resolve, reject) => {
    createTorrent(content as never, { name: 'f', pieceLength: PIECE, announceList: [], urlList: opts.urlList ?? [] } as never,
      (err: Error | null, t: Uint8Array) => { if (err) reject(err); else resolve(t) })
  })
  const torrent = await new Promise<Torrent>(resolve => { client.add(file, { maxWebConns: 8, store: MemoryChunkStore }, resolve) })
  const done = new Promise<void>(resolve => { torrent.on('done', () => { resolve() }) })
  const seed = createWebSeed(torrent, {
    connections: 8, url: seedUrl('first'), idleMs: 300, refreshUrl: opts.refreshUrl ?? (async () => { throw new Error('unexpected') })
  })
  return { torrent, seed, done }
}

test('8 requests at a time from the start, on a slow line too', async () => {
  handler = async ({ start, end }, res) => { await sleep(150); send(res, start, end); res.end() }
  const { seed, done } = await add()
  seed.attach()
  await sleep(100)
  assert.equal(open, 8)
  await done
  assert.equal(peak, 8)
})

test('dropped connections go on from the byte they stopped at', async () => {
  handler = ({ start, end, nth }, res) => {
    if (nth % 3 === 2) { send(res, start, end); res.end(); return }
    send(res, start, end, Math.floor((end - start + 1) / 2))
    setTimeout(() => res.destroy(), 20)
  }
  const { seed, done } = await add()
  seed.attach()
  await done
  assert.equal(sent, content.length, 'no byte was sent twice')
})

test('a stuck connection is replaced', async () => {
  handler = ({ start, end, nth }, res) => {
    if (nth < 8) { send(res, start, end, 1000); return } // then silence
    send(res, start, end); res.end()
  }
  const { seed, done } = await add()
  seed.attach()
  await done
  assert.equal(sent, content.length)
})

test('an expired link is renewed once, during the download', async () => {
  let valid = 'first'
  let refreshes = 0
  handler = ({ token, start, end, nth }, res) => {
    if (nth === 10) valid = 'second'
    if (token !== valid) { res.writeHead(401).end(); return }
    send(res, start, end); res.end()
  }
  const { seed, done } = await add({ refreshUrl: async () => { refreshes++; await sleep(50); return seedUrl('second') } })
  seed.attach()
  await done
  assert.equal(refreshes, 1)
})

test('a pause really stops, and resuming keeps the bytes', async () => {
  let paused = false
  handler = ({ start, end }, res) => {
    if (paused) { send(res, start, end); res.end(); return }
    send(res, start, end, 1000)
  }
  const { torrent, seed, done } = await add()
  seed.attach()
  await sleep(150)
  torrent.pause()
  seed.detach()
  paused = true
  await sleep(50)
  assert.equal(open, 0)
  const before = nth
  seed.attach()
  await sleep(200)
  assert.equal(nth, before, 'nothing is asked for while paused')
  torrent.resume()
  seed.attach()
  await done
  assert.equal(sent, content.length)
})

test('a web seed named in the .torrent gets the same treatment', async () => {
  handler = ({ token, start, end }, res) => {
    if (token !== 'second') { res.writeHead(401).end(); return }
    send(res, start, end); res.end()
  }
  const { seed, done } = await add({ urlList: [seedUrl('first')], refreshUrl: async () => seedUrl('second') })
  seed.attach()
  await done
})
