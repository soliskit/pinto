// @ts-check
// The room page entry: loads each module in order and starts the page.
import './room-pairing-events.js'
import './room-calls.js'
import './room-media.js'
import { observeSignaling, peerHooks } from './room-retention.js'
import { showError } from './room-errors.js'
import { render } from './room-render.js'
import { state } from './room-state.js'
import { roomLockSupported } from './room-admission.js'

/** @typedef {import('./room-retention.js').SignalingMessage} SignalingMessage */

// Missing library hooks refuse Join and calls with a shown error from the
// start; there is no unaccounted fallback. Deferred one microtask so every
// page module finishes evaluating first, and no message can arrive before
// the socket opens
queueMicrotask(() => {
  if (
    typeof peerHooks._getMessages === 'function' &&
    typeof peerHooks.getConnection === 'function' &&
    typeof peerHooks.socket?.on === 'function'
  ) {
    const peerSocket =
      /** @type {{ on: (event: string, listener: (message: SignalingMessage) => void) => void }} */ (
        peerHooks.socket
      )
    peerSocket.on('message', (message) => {
      observeSignaling(message)
    })
  } else {
    state.retentionBroken = true
    showError(
      'Connection problem',
      'Pinto cannot account for the messages the pairing library stores, so joining and answering are disabled.'
    )
    render()
  }
})

if (!roomLockSupported) {
  state.roomPhase = 'unsupported'
  // A distinct error from the same-name-tab Blocked state; no unlocked
  // fallback, Join stays disabled
  showError(
    'Browser not supported',
    'Pinto needs the Web Locks API to keep one tab per room, and this browser does not have it. Joining is disabled.'
  )
}

render()
