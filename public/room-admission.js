// @ts-check
// Room admission: the room lock, the room connection, Join and Leave, and roster events.
import {
  calls,
  closedRoomCalls,
  earlyCalls,
  memberSessions,
  roomKey,
  roomName,
  roomPeers,
  state
} from './room-state.js'
import { JOIN_RETRY_DELAY_MS, REQUEST_TIMEOUT_MS } from './room-config.js'
import {
  addCall,
  answerIfMember,
  removeCall,
  retireCall,
  startCall
} from './room-calls.js'
import {
  applyCamera,
  applyMic,
  errorReason,
  stopCapture
} from './room-media.js'
import { render } from './room-render.js'
import { clearError, showError } from './room-errors.js'
import { callButton, errorBox } from './room-elements.js'
import { selfId, socket } from './room-pairing.js'

// The room connection's own error is keyed apart from other connection
// problems, so a successful join clears it and nothing else
const ROOM_LOST_KEY = 'room-connection'

// Set when the room transport has spent its six attempts; a fresh Join
// click re-opens it, and the next open connection clears it
let roomTransportDead = false

// Widened for feature detection: lib types assume Web Locks always exist
const nav = /** @type {Omit<Navigator, 'locks'> & { locks?: LockManager }} */ (
  navigator
)

export const roomLockSupported = typeof nav.locks !== 'undefined'

/** Releases the held room lock; null while no lock is held */
let releaseRoomLock = /** @type {(() => void) | null} */ (null)

/**
 * Takes the Web Lock for this room name. Resolves true while held, false
 * when another tab holds it.
 * @returns {Promise<boolean>}
 */
function captureRoomLock() {
  return new Promise((resolve) => {
    navigator.locks
      .request(`pinto-${roomKey}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false)
          return
        }
        resolve(true)
        // The lock is held until this promise settles
        return /** @type {Promise<void>} */ (
          new Promise((_resolve) => {
            releaseRoomLock = () => {
              releaseRoomLock = null
              _resolve()
            }
          })
        )
      })
      .catch(() => {
        resolve(false)
      })
  })
}

/**
 * Retires the current admission: buffered join-room packets for the old
 * session drop before any flush, every call and early call closes, and
 * capture stops. Runs synchronously inside the connection's own dispatch.
 * Idempotent: Leave's own reset already does this work, and a second pass
 * finds empty lists.
 * @param {'leave' | 'lost'} phase
 */
function retireAdmission(phase) {
  state.roomEpoch++
  // A retired admission gives up the room lock: another tab may serve
  // the room while this page waits for its fresh Join click
  releaseRoomLock?.()
  // This touches socket.io's internal buffer; the served-bundle tripwire
  // in room-camera-and-bundles.test.ts pins what it relies on
  socket.sendBuffer = socket.sendBuffer.filter(
    (packet) =>
      /** @type {{ data: unknown[] }} */ (packet).data[0] !== 'join-room'
  )
  for (const peerId of calls.keys()) removeCall(peerId)
  closedRoomCalls.clear()
  roomPeers.clear()
  memberSessions.clear()
  state.rosterLoaded = false
  for (const call of earlyCalls.splice(0)) retireCall(call)
  // Ending the call ends the camera and microphone capture too
  stopCapture()
  state.roomPhase = phase
  state.joined = false
  render()
}

// A new room connection session begins: nothing from an older one may act
// on it, and rejoining takes a fresh Join click - no automatic readmission.
// The disconnect listener has already retired any older Pending or Joined
// admission synchronously, so a Pending phase here belongs only to a fresh
// Join clicked during the outage: its buffered emit rides this connection
// and must stay live
socket.on('connect', () => {
  roomTransportDead = false
  // Join waits for the first open connection; later outages leave it as is
  if (!state.socketOpened) {
    state.socketOpened = true
    render()
  }
  if (state.roomPhase !== 'pending') state.roomEpoch++
})

// The room connection ended outside the user's intent: retire admission
// synchronously, before any buffered packet for the old session can flush
socket.on('disconnect', () => {
  // Leave already retired admission; a blocked or unsupported page has none
  if (state.roomPhase !== 'pending' && state.roomPhase !== 'joined') return
  retireAdmission('lost')
  showError(
    'Connection problem',
    'The connection to the room was lost. Press Join to rejoin.',
    ROOM_LOST_KEY
  )
})

// Six transport attempts came and went: terminal for this room session
socket.io.on('reconnect_failed', () => {
  if (state.roomPhase === 'pending' || state.roomPhase === 'joined')
    retireAdmission('lost')
  // The connection error shows in every phase, so an exhaustion during a
  // silent phase is not mistaken for a page that can still join
  roomTransportDead = true
  showError(
    'Connection problem',
    state.socketOpened
      ? 'The connection to the room could not be restored. Press Join to try again.'
      : 'The connection to the server could not be made. Reload the page to try again.',
    ROOM_LOST_KEY
  )
})

callButton.addEventListener('click', () => {
  if (state.joined) {
    state.joinSerial++
    state.roomPhase = 'leave'
    releaseRoomLock?.()
    // Leaving retires every Join attempt, so a join-room packet still
    // buffered for the next connection must not be sent: the server
    // entry it would create would outlive the Leave. The packet's
    // acknowledgement stays registered and still resolves, on the
    // disconnect or on its own timeout, so nothing is left waiting.
    // This touches socket.io's internal buffer; the served-bundle
    // tripwire in room-camera-and-bundles.test.ts pins what it relies on
    socket.sendBuffer = socket.sendBuffer.filter(
      (packet) =>
        /** @type {{ data: unknown[] }} */ (packet).data[0] !== 'join-room'
    )
    for (const peerId of calls.keys()) removeCall(peerId)
    closedRoomCalls.clear()
    roomPeers.clear()
    memberSessions.clear()
    state.rosterLoaded = false
    for (const call of earlyCalls.splice(0)) retireCall(call)
    // Ending the call ends the camera and microphone capture too
    stopCapture()
    // A fresh connection leaves the room, and the server tells the others
    socket.disconnect().connect()
  } else {
    const serial = ++state.joinSerial
    const epoch = state.roomEpoch
    state.roomPhase = 'pending'
    // A terminal room transport (six attempts spent) is re-opened by the
    // fresh Join click, which starts a brand-new session
    if (roomTransportDead) socket.connect()
    let attempts = 0
    const tryJoin = () => {
      // A Leave, a newer Join or a new room session retires this attempt
      if (serial !== state.joinSerial || epoch !== state.roomEpoch) return
      socket
        .timeout(REQUEST_TIMEOUT_MS)
        .emit(
          'join-room',
          roomName,
          selfId,
          (
            /** @type {Error | null} */ error,
            /** @type {string[] | string | null} */ members
          ) => {
            if (serial !== state.joinSerial || epoch !== state.roomEpoch) return
            if (typeof members === 'string') {
              // A refusal that carries a reason - the room name is
              // outside the room-name rule - cannot succeed by retrying:
              // show the reason, back to not joined, with Join available
              state.joined = false
              state.roomPhase = 'leave'
              releaseRoomLock?.()
              // Retire requests this attempt still has waiting
              state.joinSerial++
              state.roomEpoch++
              // A join that never happened must not leave capture running
              stopCapture()
              for (const call of earlyCalls.splice(0)) retireCall(call)
              showError('Cannot join', members)
              render()
              return
            }
            // A refusal or a lost answer usually means the room still has
            // our id from a previous connection; try again until it clears
            if (error || members === null) {
              if (attempts++ < 4) {
                // 5 attempts in all, spaced by JOIN_RETRY_DELAY_MS
                setTimeout(tryJoin, JOIN_RETRY_DELAY_MS)
                return
              }
              // Still refused: back to not joined, with Join available
              state.joined = false
              state.roomPhase = 'leave'
              releaseRoomLock?.()
              // Retire requests this attempt still has waiting
              state.joinSerial++
              state.roomEpoch++
              // A join that never happened must not leave capture running
              stopCapture()
              for (const call of earlyCalls.splice(0)) retireCall(call)
              // A request the server never answered says so; only a refusal
              // means the room still holds the earlier connection
              showError(
                'Cannot join',
                error
                  ? 'The server did not answer the join request. Press Join to try again.'
                  : 'The room still holds your earlier connection. It can take up to a minute to clear. Press Join to try again.'
              )
              render()
              return
            }
            // The roster answer carries each member's id with the join
            // epoch the server announced for it
            for (const [peerId, epoch] of members) {
              roomPeers.add(peerId)
              memberSessions.set(peerId, epoch)
            }
            state.rosterLoaded = true
            state.roomPhase = 'joined'
            // The join worked, so the lost-connection warning and any
            // refusal notice from an earlier attempt are stale
            clearError(ROOM_LOST_KEY)
            clearError('Cannot join')
            render()
            // Calls that beat the roster answer get decided now, each on
            // its own: one call that fails must not abandon the rest
            for (const call of earlyCalls.splice(0)) {
              try {
                answerIfMember(call)
              } catch (error) {
                showError(
                  'Connection problem',
                  `A waiting call could not be answered: ${errorReason(error)}`
                )
                // A call that fails here belongs to no list; retire it so
                // it cannot outlive the room. Retiring must not abandon
                // the calls still waiting either
                retireCall(call)
              }
            }
          }
        )
    }
    void (async () => {
      // The room lock comes first: a second tab with this room name never
      // starts admission at all. A tab already holding the lock (a fresh
      // Join after a loss) does not ask for it again
      const held = releaseRoomLock ? true : await captureRoomLock()
      if (serial !== state.joinSerial || epoch !== state.roomEpoch) {
        // Retired while the lock was being taken; don't keep the room
        if (held) releaseRoomLock?.()
        return
      }
      if (!held) {
        state.joined = false
        state.roomPhase = 'blocked'
        // Retire requests this attempt still has waiting
        state.joinSerial++
        // A join that never happened must not leave capture running
        stopCapture()
        showError(
          'Room in use',
          'This room is open in another tab or window. Close it there first.'
        )
        const retryLink = document.createElement('a')
        retryLink.href = location.href
        retryLink.textContent = 'Try again'
        errorBox.append(retryLink)
        render()
        return
      }
      tryJoin()
      // Capture starts here, only for what the buttons ask for
      void applyMic()
      void applyCamera()
    })()
  }
  state.joined = !state.joined
  render()
})

socket.on(
  'user-connected',
  (/** @type {string} */ peerId, /** @type {unknown} */ epoch) => {
    // A page that considers itself outside the room must not call:
    // stray membership can still announce joiners to it
    if (!state.joined) return
    const knownSession = memberSessions.get(peerId)
    memberSessions.set(peerId, epoch)
    roomPeers.add(peerId)
    closedRoomCalls.delete(peerId)
    const surviving = calls.get(peerId)
    if (surviving && knownSession === epoch) {
      // The same session announced again: the kept call is still its call,
      // so no second call is placed and its recovery notice clears
      clearError(`${surviving.call.connectionId}:waiting`)
      return
    }
    if (surviving) {
      // A rejoining member starts a new session, and its page closed every
      // call when its room connection dropped: the kept call is one-sided.
      // Retire it without a failure notice and place a fresh call.
      clearError(`${surviving.call.connectionId}:waiting`)
      removeCall(peerId)
    }
    const call = startCall(peerId)
    if (!call) {
      showError(
        'Connection problem',
        'The call to the person who just joined could not be started.'
      )
      return
    }
    addCall(call, { retry: true })
  }
)

socket.on(
  'user-disconnected',
  (/** @type {string} */ peerId, /** @type {unknown} */ reason) => {
    // A normal Leave sends a namespace disconnect. Only transport failures
    // establish lost room connectivity; older servers supply no reason.
    const transportLoss =
      reason === 'ping timeout' ||
      reason === 'transport close' ||
      reason === 'transport error'
    const entry = calls.get(peerId)
    if (transportLoss && entry) {
      // Temporary room loss no longer ends a call: its own connection
      // decides. If the loss is real, ICE failure ends the call visibly;
      // if the member rejoins, the notice clears. The member leaves the
      // roster either way until then.
      roomPeers.delete(peerId)
      showError(
        'Call connection',
        'A call was interrupted. Waiting for its connection to recover.',
        `${entry.call.connectionId}:waiting`
      )
      render()
      return
    }
    const connectionId = entry?.call.connectionId ?? closedRoomCalls.get(peerId)
    closedRoomCalls.delete(peerId)
    if (connectionId && transportLoss) {
      showError(
        'Call connection',
        "A call ended because the other person's room connection was lost. No automatic redial is attempted.",
        connectionId
      )
    }
    roomPeers.delete(peerId)
    removeCall(peerId)
  }
)
