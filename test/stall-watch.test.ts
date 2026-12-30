// The watch that decides when a save in the desktop app has hung
// (apps/desktop/electron/stallWatch.cts). A save that keeps moving must never be
// given up on, however long it takes: the downloaded pieces are deleted then,
// which cuts the saved file short.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

type Watch = (progress: () => number, onStall: () => void, ticks?: number, tickMs?: number) => () => void

// A CommonJS TypeScript file of the Electron build; it has no imports, so
// removing the types is enough to load it.
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '../apps/desktop/electron/stallWatch.cts')
const code = stripTypeScriptTypes(await fs.readFile(file, 'utf8'))
const { watchForStall } = await import(`data:text/javascript,${encodeURIComponent(code)}`) as { watchForStall: Watch }

test('a save that keeps moving is never given up on', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let bytes = 0
  let stalls = 0
  const stop = watchForStall(() => bytes, () => { stalls++ })
  // Ten hours, with some progress only every 9 minutes.
  for (let minute = 1; minute <= 600; minute++) {
    if (minute % 9 === 0) bytes += 1
    t.mock.timers.tick(60_000)
  }
  assert.equal(stalls, 0)
  stop()
})

test('a save that stops moving is given up on once, after 10 minutes', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let stalls = 0
  watchForStall(() => 5, () => { stalls++ })
  for (let i = 0; i < 9; i++) t.mock.timers.tick(60_000)
  assert.equal(stalls, 0)
  for (let i = 0; i < 20; i++) t.mock.timers.tick(60_000)
  assert.equal(stalls, 1)
})

test('a stopped watch stays quiet', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let stalls = 0
  watchForStall(() => 5, () => { stalls++ })()
  for (let i = 0; i < 20; i++) t.mock.timers.tick(60_000)
  assert.equal(stalls, 0)
})
