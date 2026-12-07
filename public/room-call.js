// @ts-check
// One call with one other member: a direct WebRTC connection whose setup
// messages travel over the room connection, handed in as `send`.

/**
 * What members send each other to set a call up. The caller sends an offer,
 * the answerer an answer, and both send ICE candidates as they find them.
 * @typedef {{ type: 'offer' | 'answer', connectionId: string, sdp: string }
 *   | { type: 'candidate', connectionId: string, candidate: RTCIceCandidateInit }} Signal
 */

/** Candidates that arrive before the remote description are held, up to this many */
export const MAX_HELD_CANDIDATES = 128

/** @typedef {(...args: any[]) => void} Listener */

export class Call {
  /**
   * @param {object} options
   * @param {string} options.peer the other member's id
   * @param {string} options.connectionId names this call in every message
   * @param {RTCIceServer[]} options.iceServers
   * @param {(signal: Signal) => void} options.send
   * @param {string} [options.offer] the offer a member sent us, for an incoming call
   */
  constructor({ peer, connectionId, iceServers, send, offer }) {
    this.peer = peer
    this.connectionId = connectionId
    /** True once media has arrived, until the call closes */
    this.open = false
    /** @type {RTCPeerConnection | null} */
    this.peerConnection = null
    this.iceServers = iceServers
    this.send = send
    this.offer = offer
    this.closed = false
    this.answerReceived = false
    this.remoteDescriptionSet = false
    this.descriptionSent = false
    /** @type {RTCIceCandidateInit[]} */
    this.heldRemote = []
    /** @type {RTCIceCandidateInit[]} */
    this.heldLocal = []
    /** @type {Map<string, Listener[]>} */
    this.listeners = new Map()
  }

  /**
   * @param {'stream' | 'close' | 'iceStateChanged' | 'error'} event
   * @param {Listener} listener
   */
  on(event, listener) {
    const existing = this.listeners.get(event)
    if (existing) existing.push(listener)
    else this.listeners.set(event, [listener])
  }

  /**
   * @param {'stream' | 'close' | 'iceStateChanged' | 'error'} event
   * @param {unknown[]} args
   */
  emit(event, ...args) {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args)
    }
  }

  /**
   * Starts an outgoing call: offers our media to the other member.
   * @param {MediaStream} stream
   */
  start(stream) {
    const connection = this.connect(stream)
    this.settle(async () => {
      await connection.setLocalDescription(await connection.createOffer())
      this.sendDescription('offer', connection)
    })
  }

  /**
   * Answers the offer this call was created with.
   * @param {MediaStream} stream
   */
  answer(stream) {
    const connection = this.connect(stream)
    const sdp = /** @type {string} */ (this.offer)
    this.settle(async () => {
      await connection.setRemoteDescription({ type: 'offer', sdp })
      this.remoteDescriptionSet = true
      this.flushHeldRemote(connection)
      await connection.setLocalDescription(await connection.createAnswer())
      this.sendDescription('answer', connection)
    })
  }

  /** @param {string} sdp the other member's answer to our offer */
  handleAnswer(sdp) {
    const connection = this.peerConnection
    if (!connection || this.offer !== undefined || this.answerReceived) return
    this.answerReceived = true
    this.settle(async () => {
      await connection.setRemoteDescription({ type: 'answer', sdp })
      this.remoteDescriptionSet = true
      this.flushHeldRemote(connection)
    })
  }

  /** @param {RTCIceCandidateInit} candidate */
  addCandidate(candidate) {
    if (this.closed) return
    if (!this.remoteDescriptionSet) {
      if (this.heldRemote.length < MAX_HELD_CANDIDATES)
        this.heldRemote.push(candidate)
      return
    }
    this.applyCandidate(candidate)
  }

  /**
   * Ends the call. A call that never started a connection (an offer nobody
   * answered) closes silently; one that did emits `close` once.
   */
  close() {
    if (this.closed) return
    this.closed = true
    this.open = false
    this.heldRemote = []
    this.heldLocal = []
    const connection = this.peerConnection
    this.peerConnection = null
    if (!connection) return
    connection.onicecandidate = null
    connection.ontrack = null
    connection.oniceconnectionstatechange = null
    connection.onconnectionstatechange = null
    connection.close()
    this.emit('close')
  }

  /**
   * @param {MediaStream} stream
   * @returns {RTCPeerConnection}
   */
  connect(stream) {
    const connection = new RTCPeerConnection({ iceServers: this.iceServers })
    this.peerConnection = connection
    connection.onicecandidate = (event) => {
      if (!event.candidate) return
      const candidate = event.candidate.toJSON()
      if (this.descriptionSent) {
        this.send({
          type: 'candidate',
          connectionId: this.connectionId,
          candidate
        })
      } else {
        this.heldLocal.push(candidate)
      }
    }
    connection.ontrack = (event) => {
      const received = event.streams.at(0)
      if (!received || this.closed) return
      this.open = true
      this.emit('stream', received)
    }
    const fail = () => {
      this.emit('error', {
        type: 'negotiation-failed',
        message: `Negotiation of connection to ${this.peer} failed.`
      })
      this.close()
    }
    connection.oniceconnectionstatechange = () => {
      if (this.closed) return
      const state = connection.iceConnectionState
      this.emit('iceStateChanged', state)
      if (state === 'failed') fail()
    }
    // A remote that closed its end is reported by the DTLS transport
    connection.onconnectionstatechange = () => {
      if (this.closed) return
      if (connection.connectionState === 'failed') fail()
    }
    for (const track of stream.getTracks()) connection.addTrack(track, stream)
    return connection
  }

  /**
   * @param {'offer' | 'answer'} type
   * @param {RTCPeerConnection} connection
   */
  sendDescription(type, connection) {
    if (this.closed) return
    const sdp = connection.localDescription?.sdp
    if (sdp === undefined) throw Error('the connection made no description')
    this.send({ type, connectionId: this.connectionId, sdp })
    this.descriptionSent = true
    for (const candidate of this.heldLocal.splice(0)) {
      this.send({
        type: 'candidate',
        connectionId: this.connectionId,
        candidate
      })
    }
  }

  /** @param {RTCPeerConnection} connection */
  flushHeldRemote(connection) {
    for (const candidate of this.heldRemote.splice(0)) {
      this.applyCandidate(candidate, connection)
    }
  }

  /**
   * A candidate that does not apply (malformed, or for a call that just
   * ended) is dropped; the call still has its other candidates.
   * @param {RTCIceCandidateInit} candidate
   * @param {RTCPeerConnection | null} [connection]
   */
  applyCandidate(candidate, connection = this.peerConnection) {
    connection?.addIceCandidate(candidate).catch(() => undefined)
  }

  /**
   * Runs one setup step. A failure ends the call visibly, unless the call
   * already ended.
   * @param {() => Promise<void>} step
   */
  settle(step) {
    step().catch((/** @type {unknown} */ error) => {
      if (this.closed) return
      this.emit('error', {
        type: 'negotiation-failed',
        message: error instanceof Error ? error.message : String(error)
      })
    })
  }
}
