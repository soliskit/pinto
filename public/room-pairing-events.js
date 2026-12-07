// @ts-check
// How the page reacts to the pairing connection opening, dropping and failing.
import { peer } from './room-pairing.js'
import { clearError, showError } from './room-errors.js'
import { render } from './room-render.js'
import { PEER_RECONNECT_DELAY_MS } from './room-config.js'

// After a shown connection error the app retries on its own a bounded number
// of times, then stops and keeps the error shown; recovery is then a reload
const PEER_RECONNECT_MAX_ATTEMPTS = 3

let reconnectAttempts = 0

peer.on('open', () => {
  clearError('pairing')
  reconnectAttempts = 0
  render()
})

peer.on('disconnected', () => {
  setTimeout(() => {
    if (!peer.disconnected || peer.destroyed) return
    if (reconnectAttempts >= PEER_RECONNECT_MAX_ATTEMPTS) return
    reconnectAttempts += 1
    peer.reconnect()
  }, PEER_RECONNECT_DELAY_MS)
  // peer.open is already false here: redraw so Join disables while the
  // pairing connection is down (the open handler's render re-enables it)
  render()
})

peer.on('error', (/** @type {{ type?: string, message?: string }} */ error) => {
  showError(
    'Connection problem',
    `${String(error.type)}: ${error.message || 'No further error details are available.'}`,
    error.type === 'network' ? 'pairing' : 'Connection problem'
  )
})
