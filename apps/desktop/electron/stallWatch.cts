/**
 * Calls `onStall` once `progress` has returned the same value for `ticks`
 * checks in a row. Returns a function that stops the watch.
 *
 * Used for saving a finished download, which has no upper bound on how long it
 * may take (it grows with the file), so only a lack of progress means that
 * something is wrong. Counts checks instead of comparing clock times, so a
 * computer waking up from sleep doesn't count the time asleep as a stall.
 */
export function watchForStall (progress: () => number, onStall: () => void, ticks = 10, tickMs = 60_000): () => void {
  let last = progress()
  let still = 0
  const timer = setInterval(() => {
    const now = progress()
    if (now !== last) { last = now; still = 0; return }
    if (++still < ticks) return
    clearInterval(timer)
    onStall()
  }, tickMs)
  return () => { clearInterval(timer) }
}
