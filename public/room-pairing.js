// @ts-check
// The room connection every message of the page travels over, including the
// messages that set calls up, and who this page is on it.
import {
  configPromise,
  TRANSPORT_RETRY_DELAY_MAX_MS,
  TRANSPORT_RETRY_DELAY_MS
} from './room-config.js'

/** A random id as 32 hex digits; crypto.randomUUID needs a secure page, this does not */
export function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  )
}

/** The id other members know this page by, new on every page load */
export const selfId =
  typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : randomId()

// The room connection makes at most six transport attempts; running out is
// terminal for this room session and shows the connection error
export const socket = io({
  reconnectionAttempts: 6,
  reconnectionDelay: TRANSPORT_RETRY_DELAY_MS,
  reconnectionDelayMax: TRANSPORT_RETRY_DELAY_MAX_MS
})

// The socket opens at load with the fallback timings so the first paint is
// not held by the config answer; the server's timings replace them once the
// answer lands. These Manager setters update the live reconnect backoff.
void (async () => {
  await configPromise
  socket.io.reconnectionDelay(TRANSPORT_RETRY_DELAY_MS)
  socket.io.reconnectionDelayMax(TRANSPORT_RETRY_DELAY_MAX_MS)
})().catch(() => {
  // The page entry reports a failed config; nothing to time here
})
