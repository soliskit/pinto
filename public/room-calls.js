// @ts-check
// Calls between members: adding, removing and answering them.
import {
  calls,
  closedRoomCalls,
  earlyCalls,
  roomPeers,
  state
} from './room-state.js'
import { peer } from './room-pairing.js'
import { clearError, showError } from './room-errors.js'
import { outgoing } from './room-media.js'
import { PENDING_CALL_TIMEOUT_MS } from './room-config.js'
import { attendees } from './room-elements.js'
import { render } from './room-render.js'
import {
  RETENTION_LIMITS,
  adoptCallStash,
  drainAndForget,
  drainLibraryStore,
  isRetentionBroken,
  refuseCallUnderPressure,
  retentionFailClosed,
  retentionLedger,
  retentionTotals,
  retireCallFully,
  takeOwnedStashOnce
} from './room-retention.js'

/** @typedef {import('./room-state.js').MediaConnection} MediaConnection */
/** @typedef {import('./room-retention.js').SignalingMessage} SignalingMessage */

/**
 * Adds a call and starts its pending timeout: a call that never reaches a
 * working connection ends visibly. A call this page placed gets exactly one
 * fresh attempt, only while the other member is still in the room; the fresh
 * attempt itself never retries, so there is no redial loop. Calls this page
 * answered never retry - the caller owns retrying, so both sides cannot
 * redial into each other.
 * @param {MediaConnection} call
 * @param {{ retry?: boolean }} [options]
 */
export function addCall(call, { retry = false } = {}) {
  closedRoomCalls.delete(call.peer)
  removeCall(call.peer)
  const video = document.createElement('video')
  video.autoplay = true
  video.playsInline = true
  video.setAttribute('aria-label', 'Remote video')
  const timer = setTimeout(() => {
    const entry = calls.get(call.peer)
    if (entry?.call !== call) return
    const peerId = call.peer
    const attempt =
      entry.retry &&
      state.joined &&
      !state.retentionBroken &&
      !peer.disconnected &&
      roomPeers.has(peerId)
    // One entry per member: a retry's own timeout replaces the first notice
    showError(
      'Call connection',
      attempt
        ? 'A call could not be established in time. Trying once more.'
        : 'A call could not be established in time. The call ended.',
      `pending:${peerId}`
    )
    removeCall(peerId)
    if (!attempt) return
    const fresh = peer.call(peerId, outgoing)
    if (fresh) {
      addCall(fresh, { retry: false })
    } else {
      showError(
        'Connection problem',
        'The fresh call attempt could not be started.'
      )
    }
  }, PENDING_CALL_TIMEOUT_MS)
  calls.set(call.peer, { call, video, timer, retry })
  call.on('stream', (stream) => {
    // Established: the pending timeout and its notice are retired
    clearTimeout(timer)
    clearError(`pending:${call.peer}`)
    video.srcObject = stream
    attendees.append(video)
    render()
  })
  call.on('close', () => {
    if (calls.get(call.peer)?.call !== call) return
    if (!roomPeers.has(call.peer)) {
      // A live call entry with no roster entry exists only after a
      // server-declared transport loss: the linger branch is the sole path
      // that drops the roster entry while keeping the call. This close is
      // the browser declaring that lost call dead. End it visibly, with no
      // closedRoomCalls registration, so a later room-loss notice cannot
      // replace this terminal message.
      showError(
        'Call connection',
        'A call connection failed. The call ended.',
        call.connectionId
      )
    } else {
      closedRoomCalls.set(call.peer, call.connectionId)
    }
    removeCall(call.peer)
  })
  call.on('iceStateChanged', (state) => {
    if (calls.get(call.peer)?.call !== call) return
    if (state === 'connected' || state === 'completed') {
      clearTimeout(timer)
      clearError(`pending:${call.peer}`)
      clearError(`${call.connectionId}:waiting`)
    } else if (state === 'disconnected') {
      showError(
        'Call connection',
        'A call was interrupted. Waiting for its connection to recover.',
        `${call.connectionId}:waiting`
      )
    }
  })
  call.on('error', (error) => {
    console.error(error)
    if (calls.get(call.peer)?.call !== call) return
    if (error.type !== 'negotiation-failed') return
    showError(
      'Call connection',
      'A call connection failed. The call ended.',
      call.connectionId
    )
    removeCall(call.peer)
  })
}

/** @param {string} peerId */
export function removeCall(peerId) {
  const entry = calls.get(peerId)
  if (!entry) return
  clearTimeout(entry.timer)
  calls.delete(peerId)
  clearError(`${entry.call.connectionId}:waiting`)
  entry.call.close()
  // The wrapper retires its references: the held OFFER charge goes with
  // them, and the drain runs before the accounting is removed
  drainAndForget(entry.call.connectionId)
  entry.video.remove()
  render()
}

/** Answers a call from a room member and closes any other */
export function answerIfMember(/** @type {MediaConnection} */ call) {
  if (!roomPeers.has(call.peer)) {
    retireCallFully(call)
    return
  }
  // The library silently retires a waiting call when a duplicate offer
  // arrives for its connection id; never answer a call it no longer
  // tracks - answering one throws and abandons the calls behind it. The
  // replacement call owns the ledger entry now; release only if it does not
  if (peer.getConnection(call.peer, call.connectionId) !== call) {
    const entry = retentionLedger.get(call.connectionId)
    if (entry?.pendingCall === call) drainAndForget(call.connectionId)
    return
  }
  if (state.retentionBroken) {
    retireCallFully(call)
    return
  }
  const entry = retentionLedger.get(call.connectionId)
  if (!entry) {
    retentionFailClosed(
      Error('answering a call with no retention ledger entry')
    )
    retireCallFully(call)
    return
  }
  // Extract post-OFFER retention before answering: the library's own
  // answer() replay would deliver it without the sender check
  const retained = drainLibraryStore(call.connectionId)
  const stash = takeOwnedStashOnce(entry, call)
  entry.pendingCall = null
  entry.offerLive = true
  const totals = retentionTotals()
  if (
    totals.liveOffers > RETENTION_LIMITS.liveOffers ||
    totals.liveOfferBytes > RETENTION_LIMITS.liveOfferAggregateBytes
  ) {
    refuseCallUnderPressure(
      call,
      'A call was refused because too many calls are already held.'
    )
    return
  }
  call.answer(outgoing)
  // Source-filtered replay in arrival order: the stash, then what the
  // library retained after the offer. Both are already drained, so this
  // is the only delivery and it happens exactly once
  for (const message of [...stash, ...retained]) {
    if (message.src === call.peer) {
      // The messages came from the library's own store: its server-message
      // shape is what answer() itself would have replayed (the type is not
      // exported, so the cast goes through the call)
      const replayable =
        /** @type {{ handleMessage: (m: SignalingMessage) => void }} */ (
          /** @type {unknown} */ (call)
        )
      replayable.handleMessage(message)
    }
  }
  addCall(call)
}

peer.on('call', (call) => {
  if (state.retentionBroken) {
    retireCallFully(call)
    return
  }
  // Pre-OFFER messages are extracted before the library's own replay can
  // deliver them without a sender check; they wait for the answer
  adoptCallStash(call)
  // A collision or stash overflow above refused this call already
  if (
    isRetentionBroken() ||
    peer.getConnection(call.peer, call.connectionId) !== call
  ) {
    return
  }
  if (!state.joined) {
    retireCallFully(call)
    return
  }
  // A duplicate offer for a waiting call's connection id silently retires
  // that call in the library; stop tracking what it retired. The
  // replacement call owns the ledger entry now; release only if it does not
  for (let index = earlyCalls.length - 1; index >= 0; index--) {
    const waiting = earlyCalls[index]
    if (peer.getConnection(waiting.peer, waiting.connectionId) !== waiting) {
      earlyCalls.splice(index, 1)
      const entry = retentionLedger.get(waiting.connectionId)
      if (entry?.pendingCall === waiting) drainAndForget(waiting.connectionId)
    }
  }
  // Members can hear about us and call before our roster answer arrives;
  // those calls wait for it instead of being refused by mistake
  if (!state.rosterLoaded) {
    earlyCalls.push(call)
    return
  }
  answerIfMember(call)
})

peer.on(
  'connection',
  (/** @type {import('peerjs').DataConnection} */ connection) => {
    // The app never opens data connections: refuse the unsolicited inbound
    // path and drain anything stored under the connection ID. This runs
    // inside the library's own dispatch, before its replay, so the drain
    // leaves nothing for the closed connection to receive
    drainAndForget(connection.connectionId)
    try {
      connection.close()
    } catch (error) {
      console.error(error)
    }
  }
)
