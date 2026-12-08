// @ts-check
// Calls between members: adding, removing and answering them.
import {
  calls,
  closedRoomCalls,
  earlyCalls,
  roomPeers,
  state
} from './room-state.js'
import { Call } from './room-call.js'
import { randomId, selfId, socket } from './room-pairing.js'
import { config, PENDING_CALL_TIMEOUT_MS } from './room-config.js'
import { clearError, showError } from './room-errors.js'
import { errorReason, outgoing } from './room-media.js'
import { attendees } from './room-elements.js'
import { render } from './room-render.js'

/** @typedef {import('./room-call.js').Signal} Signal */

// Offers that arrive before the roster answer wait for it; this many wait
// at most. A full room is twenty members, so nineteen callers is the most
// a room can place; a further waiting offer comes from a member offering
// again before our answer and is refused.
const MAX_EARLY_CALLS = 19

/**
 * Places a call to a member. Nothing is placed when the browser cannot
 * start the connection.
 * @param {string} peerId
 * @returns {Call | undefined}
 */
export function startCall(peerId) {
  const call = new Call({
    peer: peerId,
    connectionId: `mc_${randomId()}`,
    iceServers: config.iceServers,
    send: (signal) => {
      socket.emit('signal', selfId, peerId, signal)
    }
  })
  try {
    call.start(outgoing)
  } catch (error) {
    console.error(error)
    call.close()
    return undefined
  }
  return call
}

/**
 * Adds a call and starts its pending timeout: a call that never reaches a
 * working connection ends visibly. A call this page placed gets exactly one
 * fresh attempt, only while the other member is still in the room; the fresh
 * attempt itself never retries, so there is no redial loop. Calls this page
 * answered never retry - the caller owns retrying, so both sides cannot
 * redial into each other.
 * @param {Call} call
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
      entry.retry && state.joined && socket.connected && roomPeers.has(peerId)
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
    const fresh = startCall(peerId)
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
  call.on('stream', (/** @type {MediaStream} */ stream) => {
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
  call.on('iceStateChanged', (/** @type {string} */ state) => {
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
  call.on(
    'error',
    (/** @type {{ type?: string, message?: string }} */ error) => {
      console.error(error)
      if (calls.get(call.peer)?.call !== call) return
      if (error.type !== 'negotiation-failed') return
      const detail = error.message?.trim()
      showError(
        'Call connection',
        `A call connection failed. The call ended. Error type: ${error.type}. ${
          detail
            ? `Detail: ${detail}`
            : 'No further error details are available.'
        }`,
        call.connectionId
      )
      removeCall(call.peer)
    }
  )
}

/** @param {string} peerId */
export function removeCall(peerId) {
  const entry = calls.get(peerId)
  if (!entry) return
  clearTimeout(entry.timer)
  calls.delete(peerId)
  clearError(`${entry.call.connectionId}:waiting`)
  entry.call.close()
  entry.video.remove()
  render()
}

/**
 * Closes a call that was never added, or is leaving the early list.
 * @param {Call} call
 */
export function retireCall(call) {
  const earlyIndex = earlyCalls.indexOf(call)
  if (earlyIndex >= 0) earlyCalls.splice(earlyIndex, 1)
  try {
    call.close()
  } catch (error) {
    console.error(error)
  }
}

/** Answers a call from a room member and closes any other */
export function answerIfMember(/** @type {Call} */ call) {
  if (!roomPeers.has(call.peer)) {
    retireCall(call)
    return
  }
  call.answer(outgoing)
  addCall(call)
}

/**
 * The incoming call with this id: one already answered, or one still
 * waiting for the roster.
 * @param {string} peerId
 * @param {string} connectionId
 */
function findCall(peerId, connectionId) {
  const answered = calls.get(peerId)?.call
  if (answered?.connectionId === connectionId) return answered
  return earlyCalls.find(
    (waiting) =>
      waiting.peer === peerId && waiting.connectionId === connectionId
  )
}

/**
 * @param {string} peerId
 * @param {string} connectionId
 * @param {string} sdp
 */
function receiveOffer(peerId, connectionId, sdp) {
  // A page outside the room takes no calls
  if (!state.joined) return
  // A repeated offer for a call already here changes nothing
  if (findCall(peerId, connectionId)) return
  const call = new Call({
    peer: peerId,
    connectionId,
    iceServers: config.iceServers,
    send: (signal) => {
      socket.emit('signal', selfId, peerId, signal)
    },
    offer: sdp
  })
  // Members can hear about us and call before our roster answer arrives;
  // those calls wait for it instead of being refused by mistake
  if (!state.rosterLoaded) {
    if (earlyCalls.length >= MAX_EARLY_CALLS) {
      showError(
        'Connection problem',
        'A call was refused because too many calls are still waiting.'
      )
      return
    }
    earlyCalls.push(call)
    return
  }
  try {
    answerIfMember(call)
  } catch (error) {
    showError(
      'Connection problem',
      `A call could not be answered: ${errorReason(error)}`
    )
    retireCall(call)
  }
}

// The server passes these between members of one room and names the
// sender itself, so the sender id is the member's, never a claim
socket.on(
  'signal',
  (/** @type {unknown} */ from, /** @type {unknown} */ message) => {
    if (typeof from !== 'string' || typeof message !== 'object' || !message)
      return
    const { type, connectionId, sdp, candidate } =
      /** @type {Record<string, unknown>} */ (message)
    if (typeof connectionId !== 'string') return
    if (type === 'offer' && typeof sdp === 'string') {
      receiveOffer(from, connectionId, sdp)
    } else if (type === 'answer' && typeof sdp === 'string') {
      const call = calls.get(from)?.call
      if (call?.connectionId === connectionId) call.handleAnswer(sdp)
    } else if (
      type === 'candidate' &&
      typeof candidate === 'object' &&
      candidate
    ) {
      findCall(from, connectionId)?.addCandidate(
        /** @type {RTCIceCandidateInit} */ (candidate)
      )
    }
  }
)
