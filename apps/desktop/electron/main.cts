import { app, BrowserWindow, dialog, ipcMain, net, powerSaveBlocker, protocol } from 'electron'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { extname, isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { clearCredentials, loadCredentials, saveCredentials } from './credentials.cjs'
import { clearCookiesForOrigin, getCookie, setCookie, performFetch, type FetchRequest } from './netFetch.cjs'
import { getPiece, listKeys, putPiece, removeKey, removePieces } from './pieceCache.cjs'
import { repairDownload, type RepairRequest } from './pieceRepair.cjs'
import { watchForStall } from './stallWatch.cjs'
import { JsonStore } from './store.cjs'

const APP_SCHEME = 'p2file'
const RENDERER_DEV_URL = process.env.ELECTRON_RENDERER_URL
const RENDERER_DIST = join(__dirname, '..', 'dist')

// Registered before `app.whenReady()` (required) as `standard` + `secure` +
// `supportFetchAPI` + `allowServiceWorkers` — the production equivalent of
// dev's `http://localhost`: a real origin the renderer can register a
// service worker against (WebTorrent's streamed-save path needs one, same
// as the browser web client) and that qualifies as a secure context for the
// File System Access API (`showSaveFilePicker`). A `file://` window can do
// neither reliably.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, allowServiceWorkers: true }
  }
])

const settingsStore = new JsonStore('settings.json')

/** Mirrors the Settings screen's chosen folder — read by the `will-download`
 * handler below, updated once at startup and again whenever the user
 * changes it. Same role as the Tauri build's `DownloadDirState`. */
const downloadDir = { current: null as string | null }

interface DownloadCompletedInfo {
  filename: string
  path: string
  state: 'completed' | 'cancelled' | 'interrupted'
}

/**
 * Lets the renderer await its *own* download finishing (the click that
 * starts one is a one-way navigation with no other completion signal) —
 * matched by arrival order (a ticket per `registerPendingDownload` call,
 * claimed FIFO by `will-download` below), not by filename.
 * Filename matching was tried first and is exactly what broke: retrying the
 * same file (a very normal thing to do) reuses the same name, and an old,
 * already-finished download's broadcast could satisfy a brand new listener
 * waiting on that same name — resolving with the wrong path (and, via the
 * checksum feature, hashing the wrong file entirely).
 */
let nextDownloadTicket = 0
const pendingDownloadQueue: number[] = []
interface DownloadTicket {
  /** Exact destination chosen by the user ("Save as…" / "ask each time").
   * Unset means "the default download folder, renamed on collision". */
  savePath?: string
  /** Set once Electron has started this download. */
  item?: Electron.DownloadItem
  info?: DownloadCompletedInfo
  resolve?: (info: DownloadCompletedInfo) => void
}
const downloadTickets = new Map<number, DownloadTicket>()

/** Appends "-1", "-2", ... before the extension until an unused name is
 * found, rather than silently overwriting an existing file — `setSavePath`
 * (unlike leaving Electron to pick the path itself) writes to exactly the
 * path given, no built-in collision handling. */
function uniqueSavePath (dir: string, filename: string): string {
  const ext = extname(filename)
  const base = filename.slice(0, filename.length - ext.length)
  let candidate = join(dir, filename)
  for (let n = 1; existsSync(candidate); n++) {
    candidate = join(dir, `${base}-${n}${ext}`)
  }
  return candidate
}

// Backs the "keep the machine awake during transfers" setting (off by
// default) — the renderer decides *when* to hold this (an active
// download/upload) and calls power:setKeepAwake accordingly; this only
// tracks the single blocker so repeated `true` calls don't leak blockers.
let keepAwakeBlockerId: number | null = null

function stopKeepAwake (): void {
  if (keepAwakeBlockerId !== null) {
    if (powerSaveBlocker.isStarted(keepAwakeBlockerId)) powerSaveBlocker.stop(keepAwakeBlockerId)
    keepAwakeBlockerId = null
  }
}

let mainWindow: BrowserWindow | null = null

async function createWindow (): Promise<void> {
  mainWindow = new BrowserWindow({
    title: 'P2File',
    width: 1080,
    height: 720,
    minWidth: 720,
    minHeight: 480,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  // Real WebTorrent P2P transfers run in this window (see
  // src/lib/torrentDownloads.ts) exactly like the browser client; finished
  // downloads surface as a normal "download" (via WebTorrent's own service
  // worker, or a File System Access / Blob fallback) — this redirects that
  // into the user's configured default download folder instead of Electron's
  // own default Downloads dir / a native Save As prompt.
  //
  // The ticket is claimed here (when the download *starts*), not when it
  // finishes: downloads can finish in a different order than they started,
  // and the ticket also carries where this particular download should go.
  mainWindow.webContents.session.on('will-download', (_event, item) => {
    const ticketId = pendingDownloadQueue.shift()
    const ticket = ticketId === undefined ? undefined : downloadTickets.get(ticketId)
    if (ticket) ticket.item = item
    const dir = downloadDir.current
    if (ticket?.savePath) {
      // Already confirmed by the user in the native Save dialog (which asks
      // about overwriting), so use it exactly as chosen.
      item.setSavePath(ticket.savePath)
    } else if (dir) {
      item.setSavePath(uniqueSavePath(dir, item.getFilename()))
    }
    item.once('done', (_evt, state) => {
      if (ticketId === undefined || !ticket) return
      const info: DownloadCompletedInfo = { filename: item.getFilename(), path: item.getSavePath(), state }
      if (ticket.resolve) { ticket.resolve(info); downloadTickets.delete(ticketId) } else { ticket.info = info }
    })
  })

  if (RENDERER_DEV_URL) {
    await mainWindow.loadURL(RENDERER_DEV_URL)
  } else {
    await mainWindow.loadURL(`${APP_SCHEME}://app/index.html`)
  }
}

app.whenReady().then(() => {
  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url)
    const pathname = decodeURIComponent(url.pathname === '/' || url.pathname === '' ? '/index.html' : url.pathname)
    return net.fetch(pathToFileURL(join(RENDERER_DIST, pathname)).toString())
  })
  void createWindow()
}).catch((err: unknown) => {
  console.error('failed to start P2File:', err)
  app.quit()
})

app.on('window-all-closed', () => {
  stopKeepAwake()
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) void createWindow()
})

// --- IPC surface, exposed to the renderer via electron/preload.cts --------

ipcMain.handle('credentials:save', (_e, server: string, username: string, refreshToken: string) => {
  saveCredentials(server, username, refreshToken)
})
ipcMain.handle('credentials:load', (_e, server: string) => loadCredentials(server))
ipcMain.handle('credentials:clear', (_e, server: string) => {
  clearCredentials(server)
  clearCookiesForOrigin(new URL(server).origin)
})

// Read/seed the main-process cookie jar — used to persist and restore the
// refresh token (p2f_refresh) across app restarts (F9).
ipcMain.handle('net:getCookie', (_e, origin: string, name: string) => getCookie(origin, name) ?? null)
ipcMain.handle('net:setCookie', (_e, origin: string, name: string, value: string) => { setCookie(origin, name, value) })

ipcMain.handle('downloads:defaultDir', () => app.getPath('downloads'))
ipcMain.handle('downloads:pickFolder', async () => {
  if (!mainWindow) return null
  const res = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: 'Choose a default download folder' })
  return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]
})
ipcMain.handle('downloads:setDir', (_e, path: string | null) => { downloadDir.current = path })

// "Save as…" and the "ask where to save each time" setting. Shown when the
// download is *requested* (not when it finishes), so the user picks a place
// once and a long transfer can then finish unattended. The main process has
// no user-gesture requirement, unlike the renderer's showSaveFilePicker.
ipcMain.handle('downloads:askSavePath', async (_e, suggestedName: string) => {
  if (!mainWindow) return null
  const base = downloadDir.current ?? app.getPath('downloads')
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'Save as',
    defaultPath: join(base, typeof suggestedName === 'string' ? suggestedName : ''),
    properties: ['createDirectory', 'showOverwriteConfirmation']
  })
  return res.canceled || !res.filePath ? null : res.filePath
})

// --- Piece cache (see electron/pieceCache.cts) ---------------------------
ipcMain.handle('cache:defaultDir', () => join(app.getPath('userData'), 'download-cache'))
ipcMain.handle('cache:pickFolder', async () => {
  if (!mainWindow) return null
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Choose a folder for download parts'
  })
  return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]
})
ipcMain.handle('cache:put', (_e, dir: string, key: string, index: number, buf: Uint8Array) => putPiece(dir, key, index, buf))
ipcMain.handle('cache:get', (_e, dir: string, key: string, index: number, offset: number, length: number | undefined, expectedLength: number) =>
  getPiece(dir, key, index, offset, length, expectedLength))
ipcMain.handle('cache:removePieces', (_e, dir: string, key: string, fromIndex: number, toIndex: number) =>
  removePieces(dir, key, fromIndex, toIndex))
ipcMain.handle('cache:removeKey', (_e, dir: string, key: string) => removeKey(dir, key))
ipcMain.handle('cache:listKeys', (_e, dir: string) => listKeys(dir))

ipcMain.handle('settings:get', (_e, key: string) => settingsStore.get(key))
ipcMain.handle('settings:set', (_e, key: string, value: unknown) => { settingsStore.set(key, value) })
ipcMain.handle('settings:delete', (_e, key: string) => { settingsStore.delete(key) })

// A request carrying a progressId gets its body streamed, and every chunk
// handed to the socket is echoed back to the sender as an upload:progress
// event — that's what drives the desktop client's upload rate and progress
// bar (see src/context/UploadsContext.tsx).
ipcMain.handle('net:fetch', (e, req: FetchRequest) => {
  const { progressId } = req
  if (progressId === undefined) return performFetch(req)
  return performFetch(req, (sent, total) => {
    if (!e.sender.isDestroyed()) e.sender.send('net:uploadProgress', progressId, sent, total)
  })
})

// 'prevent-app-suspension' keeps the system from sleeping while transfers
// are active without also forcing the display to stay on — starting an
// already-started blocker is avoided so this stays idempotent under the
// renderer's polling.
ipcMain.handle('power:setKeepAwake', (_e, enabled: boolean) => {
  if (enabled) {
    if (keepAwakeBlockerId === null || !powerSaveBlocker.isStarted(keepAwakeBlockerId)) {
      keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension')
    }
  } else {
    stopKeepAwake()
  }
})

// See the DownloadCompletedInfo/pendingDownloadQueue doc comment above —
// call registerPendingDownload() and only *then* trigger the download, so
// this ticket is queued before its `will-download` can possibly fire.
ipcMain.handle('downloads:registerPending', (_e, savePath?: string | null) => {
  const id = nextDownloadTicket++
  downloadTickets.set(id, typeof savePath === 'string' && isAbsolute(savePath) ? { savePath } : {})
  pendingDownloadQueue.push(id)
  return id
})
ipcMain.handle('downloads:awaitCompletion', async (_e, ticketId: number) => {
  const ticket = downloadTickets.get(ticketId)
  if (!ticket) throw new Error('unknown download ticket')
  if (ticket.info) { downloadTickets.delete(ticketId); return ticket.info }
  // No limit on the total time: a big file can take hours to write, and the
  // renderer deletes the downloaded pieces as soon as this settles, which would
  // cut off a save that is still running. Only a save that stops moving is
  // given up on.
  return await new Promise<DownloadCompletedInfo>((resolve, reject) => {
    const stopWatching = watchForStall(() => ticket.item?.getReceivedBytes() ?? -1, () => {
      downloadTickets.delete(ticketId)
      ticket.resolve = undefined
      const { item } = ticket
      if (item) {
        // Incomplete, which the renderer fixes with a repair. Paused so that it
        // can't write to the file during that.
        item.pause()
        resolve({ filename: item.getFilename(), path: item.getSavePath(), state: 'interrupted' })
      } else {
        // Never started. Its place in the queue must not go to the next download.
        const queued = pendingDownloadQueue.indexOf(ticketId)
        if (queued !== -1) pendingDownloadQueue.splice(queued, 1)
        reject(new Error('the save did not start'))
      }
    })
    ticket.resolve = (info) => { stopWatching(); resolve(info) }
  })
})

// Streamed (constant-memory) SHA-256 of a saved download, for the renderer
// to compare against the server's plaintext hash — the renderer itself has
// no way to re-read an auto-saved file (only the main process has real
// filesystem access), and a streamed hash here scales to arbitrarily large
// files the same way the download/decrypt path already does.
ipcMain.handle('downloads:hashFile', async (_e, filePath: string) => {
  try {
    const hash = createHash('sha256')
    await pipeline(createReadStream(filePath), hash)
    return hash.digest('hex')
  } catch {
    return null
  }
})

// Fixes a saved download that failed its checksum by re-fetching only the
// pieces that are missing or damaged (see electron/pieceRepair.cts). Progress
// goes back to the renderer as downloads:repairProgress events.
// The renderer is the side that is signed in, so it also gets asked for a new
// webseed URL (downloads:repairLinkExpired) when the token in the first one
// expires; the answer comes as downloads:repairLink.
const repairs = new Map<string, AbortController>()
const repairLinks = new Map<string, (url: string | null) => void>()
const isHttpUrl = (url: unknown): url is string => typeof url === 'string' && /^https?:\/\//.test(url)
ipcMain.handle('downloads:repair', async (e, repairId: string, req: RepairRequest) => {
  if (typeof req?.filePath !== 'string' || !isAbsolute(req.filePath)) throw new Error('repair needs an absolute file path')
  if (!isHttpUrl(req.webseed)) throw new Error('repair needs an http(s) webseed URL')
  const controller = new AbortController()
  repairs.set(repairId, controller)
  const refreshUrl = async (): Promise<string> => {
    const url = await new Promise<string | null>(resolve => {
      controller.signal.addEventListener('abort', () => { resolve(null) }, { once: true })
      if (e.sender.isDestroyed()) { resolve(null); return }
      repairLinks.set(repairId, resolve)
      e.sender.send('downloads:repairLinkExpired', repairId)
    })
    repairLinks.delete(repairId)
    if (!isHttpUrl(url)) throw new Error('no new link')
    return url
  }
  try {
    return await repairDownload(req, (phase, done, total) => {
      if (!e.sender.isDestroyed()) e.sender.send('downloads:repairProgress', repairId, phase, done, total)
    }, controller.signal, { refreshUrl })
  } finally {
    repairs.delete(repairId)
  }
})
ipcMain.handle('downloads:repairLink', (_e, repairId: string, url: string | null) => { repairLinks.get(repairId)?.(url) })
ipcMain.handle('downloads:cancelRepair', (_e, repairId: string) => { repairs.get(repairId)?.abort() })
