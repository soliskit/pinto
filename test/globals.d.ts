declare global {
  /** A room page's call, as the recorders in room-fixtures.ts see it */
  interface TestCall {
    peer: string
    connectionId: string
    open: boolean
    /** Set on a call that answers an offer; the offer's description */
    offer?: string
    /** Null once the call closed; typed as present so tests read it plainly */
    peerConnection: RTCPeerConnection
    on: (event: string, listener: (...args: unknown[]) => void) => void
    emit: (event: string, ...args: unknown[]) => void
    start: (stream: MediaStream) => void
    answer: (stream: MediaStream) => void
    close: () => void
  }
  const io: typeof import('socket.io-client').io
  interface Window {
    /** Capture requests held by the gatedCapture test init, oldest first */
    captureGate: {
      constraints: MediaStreamConstraints | undefined
      resolve: (stream: MediaStream) => void
      reject: (reason?: unknown) => void
    }[]
    /** The ungated getUserMedia, saved by the gatedCapture test init */
    realGetUserMedia: (
      constraints?: MediaStreamConstraints
    ) => Promise<MediaStream>
    /** Join answers held by the heldJoinAnswer test init, oldest first.
     *  Only server answers that actually arrived are held; ack errors
     *  (timeout, disconnect flush) are delivered immediately */
    heldJoinAnswers: { answer: unknown[]; release: () => void }[]
    /** Releases the oldest held join answer; throws when none is held */
    releaseJoinAnswer: () => void
    /** The room page's socket, stashed by the heldJoinAnswer test init */
    roomSocket: ReturnType<typeof io>
    /** [room, id] arguments of every join-room emit, in emission order
     *  (spyJoin and suppressJoinAckDelivery test inits) */
    joinEmits: unknown[][]
    /** Join-room attempts tagged by the heldJoinAnswer and
     *  suppressJoinAckDelivery test inits, in emission order; the outcome
     *  records the ack resolving in either direction. Harness metadata
     *  only, never transmitted */
    joinAttempts: {
      id: number
      outcome?: { answer: unknown[] } | { error: string }
    }[]
    /** Events the room page's socket sent, when a test registers
     *  onAnyOutgoing before a reconnect flush */
    outgoingPackets: string[]
    /** The socket id of a replacement connection, when a test records it */
    reconnectedAs: string | undefined
    /** Ids announced to the room page's own user-connected test listener */
    announcedPeers: string[]
    /** Callers whose calls the room page received (recordRoomCalls init) */
    incomingCalls: string[]
    /** Callers whose incoming calls the room page closed (recordRoomCalls) */
    closedCalls: string[]
    /** Callers whose incoming calls the room page answered (recordRoomCalls) */
    answeredCalls: string[]
    /** Incoming calls the room page answered (recordRoomCalls) */
    answeredConns: TestCall[]
    /** Callers whose wrapped answer throws instead of answering; a test
     *  sets this to prove failure isolation (recordRoomCalls) */
    failingAnswers: string[] | undefined
    /** Streams received on the room page's outgoing calls, by sender (recordRoomCalls) */
    outgoingStreams: { peer: string; stream: MediaStream }[]
    /** The room page's outgoing call connections (recordRoomCalls) */
    outgoingConns: TestCall[]
    /** Streams the room page passed to its outgoing calls (recordRoomCalls) */
    outgoingLocalStreams: MediaStream[]
    recorded: {
      /** The camera and microphone stream room.js got */
      media?: MediaStream
      /** Every stream any getUserMedia call returned, oldest first */
      mediaStreams: MediaStream[]
      peerConnections: RTCPeerConnection[]
      /** Hooks run on every socket the page opens, before its own code (see record in helpers.ts) */
      onSocket: ((socket: ReturnType<typeof io>) => void)[]
    }
    caller: {
      /** The id it joins rooms with and sends call messages from */
      id: string
      stream: MediaStream
      /** Ids of the calls answered with a stream */
      answered: Set<string>
      /** Its Socket.IO connection, once it joins a room */
      socket?: ReturnType<typeof io>
      /** Offers a call to a member; the callback gets each stream received */
      call: (peerId: string, onStream?: (stream: MediaStream) => void) => void
    }
  }
}

export {}
