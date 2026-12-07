// Shared setup for the room page tests: the server and browser they share,
// page and room helpers, and the in-page recorders. Importing this file
// registers the setup and cleanup hooks for the importing test file.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before } from 'node:test'
import { type Browser, type BrowserContext, type Page } from 'playwright'
import { io } from 'socket.io-client'
import { launchBrowser, record, startServer, type Server } from './helpers.ts'

export function withoutCamera() {
  navigator.mediaDevices.getUserMedia = () =>
    Promise.reject(new DOMException('Permission denied', 'NotAllowedError'))
}

/** Holds every capture request until the test releases it */
export function gatedCapture() {
  window.realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(
    navigator.mediaDevices
  )
  window.captureGate = []
  navigator.mediaDevices.getUserMedia = (constraints) =>
    new Promise((resolve, reject) => {
      window.captureGate.push({ constraints, resolve, reject })
    })
}

/** Holds the page's processing of join answers until the test releases them,
 * oldest first, the way captureGate queues capture requests */
export function heldJoinAnswer() {
  window.recorded.onSocket.push((socket) => {
    window.roomSocket = socket
    const realEmit = socket.emit.bind(socket)
    socket.emit = (event: string, ...rest: unknown[]) => {
      const callback = rest.at(-1)
      if (event === 'join-room' && typeof callback === 'function') {
        rest.pop()
        // Tag the attempt: the id stays harness metadata, never
        // transmitted, and its ack outcome is recorded when the
        // acknowledgement resolves in either direction
        const attempt: {
          id: number
          outcome?: { answer: unknown[] } | { error: string }
        } = { id: window.joinAttempts.length + 1 }
        window.joinAttempts.push(attempt)
        // The answer itself arrived in time: socket.io clears its ack
        // timeout on arrival. Only the page's processing is held.
        const ack = callback as (...args: unknown[]) => unknown
        return realEmit(event, ...rest, (...answer: unknown[]) => {
          const [error] = answer as [Error | null, ...unknown[]]
          // Errors (ack timeout, disconnect flush) fire at once, the
          // way socket.io would deliver them; only answers that
          // actually arrived are held, with their raw payload
          if (error !== null) {
            attempt.outcome = { error: String(error) }
            return ack(...answer)
          }
          attempt.outcome = { answer }
          window.heldJoinAnswers.push({
            answer,
            release: () => ack(...answer)
          })
          return undefined
        })
      }
      return realEmit(event, ...rest)
    }
  })
  window.heldJoinAnswers = []
  window.joinAttempts = []
  window.releaseJoinAnswer = () => {
    const held = window.heldJoinAnswers.shift()
    // A release with nothing held is a test bug, not a no-op
    if (!held) throw new Error('no held join answer to release')
    held.release()
  }
}

/** Records, by caller id, every offer the room page receives, every
 * incoming call it closes or answers, the calls it answers, and every
 * stream the page's outgoing calls receive with its sender's id. The call
 * class is the page's own module: patching its prototype here reaches the
 * calls the page makes. */
export function recordRoomCalls() {
  window.incomingCalls = []
  window.closedCalls = []
  window.answeredCalls = []
  window.answeredConns = []
  window.outgoingStreams = []
  window.outgoingConns = []
  window.outgoingLocalStreams = []
  window.recorded.onSocket.push((socket) => {
    // Registered before the page's own listener, so the offer is recorded
    // even when the page turns it down
    socket.on('signal', (from: string, message: { type?: string }) => {
      if (message.type === 'offer') window.incomingCalls.push(from)
    })
  })
  const callModule = '/room-call.js'
  void (import(callModule) as Promise<{ Call: { prototype: TestCall } }>).then(
    // eslint-disable-next-line promise/always-return
    ({ Call }) => {
      const proto = Call.prototype
      const realStart = proto.start
      proto.start = function (this: TestCall, stream: MediaStream) {
        window.outgoingConns.push(this)
        window.outgoingLocalStreams.push(stream)
        this.on('stream', (received) =>
          window.outgoingStreams.push({
            peer: this.peer,
            stream: received as MediaStream
          })
        )
        realStart.call(this, stream)
      }
      const realAnswer = proto.answer
      proto.answer = function (this: TestCall, stream: MediaStream) {
        window.answeredCalls.push(this.peer)
        // A test names callers whose answer fails, to prove one
        // failing waiting call cannot abandon the rest
        if (window.failingAnswers?.includes(this.peer))
          throw new Error('injected answer failure')
        window.answeredConns.push(this)
        realAnswer.call(this, stream)
      }
      const realClose = proto.close
      proto.close = function (this: TestCall) {
        if (this.offer !== undefined) window.closedCalls.push(this.peer)
        realClose.call(this)
      }
    }
  )
}

/**
 * Records the events a page's calls and room socket receive, each with the
 * page state read after its dispatch settles. The log is append-only:
 * assertions read the record, never a transient live DOM. Entries bind only
 * temporal association (this event's dispatch left this page state).
 */
export function recordCallTimeline() {
  type Entry = {
    i: number
    event: string
    conn?: string
    state?: string
    type?: string
    peer?: string
    reason?: unknown
    errorAfter?: string | null
    statusAfter?: string | null
  }
  const w = window as unknown as {
    callTimeline: Entry[]
    outgoingConns: TestCall[]
    outgoingLocalStreams: MediaStream[]
  }
  w.callTimeline = []
  w.outgoingConns = []
  w.outgoingLocalStreams = []
  const snapshot = (entry: Entry) => {
    const error = document.querySelector('#error')
    const status = document.querySelector('#status')
    entry.errorAfter =
      error && !(error as HTMLElement).hidden ? error.textContent : null
    entry.statusAfter = status?.textContent ?? null
    const settled = {
      i: entry.i,
      errorAfter: entry.errorAfter,
      statusAfter: entry.statusAfter
    }
    console.log(`Call-timeline-settled ${JSON.stringify(settled)}`)
  }
  // Incoming events reach onAny listeners before the page's own handlers
  window.recorded.onSocket.push((socket) => {
    socket.onAny((event: string, ...eventArgs: unknown[]) => {
      const entry: Entry = {
        i: w.callTimeline.length,
        event,
        peer: eventArgs[0] as string,
        reason: eventArgs[1]
      }
      w.callTimeline.push(entry)
      console.log(`Call-timeline-event ${JSON.stringify(entry)}`)
      // After the page's synchronous handlers for this event settle
      queueMicrotask(() => {
        snapshot(entry)
      })
    })
  })
  const callModule = '/room-call.js'
  void (import(callModule) as Promise<{ Call: { prototype: TestCall } }>).then(
    // eslint-disable-next-line promise/always-return
    ({ Call }) => {
      const proto = Call.prototype
      const realStart = proto.start
      proto.start = function (this: TestCall, stream: MediaStream) {
        w.outgoingConns.push(this)
        w.outgoingLocalStreams.push(stream)
        const realEmit = this.emit.bind(this)
        // The entry is pushed BEFORE dispatch so nested emissions keep
        // chronological order; the page state is attached after dispatch.
        this.emit = (event: string, ...eventArgs: unknown[]) => {
          const entry: Entry = {
            i: w.callTimeline.length,
            event,
            conn: this.connectionId
          }
          if (event === 'iceStateChanged') entry.state = eventArgs[0] as string
          if (event === 'error') {
            const type = (eventArgs[0] as { type?: string } | undefined)?.type
            if (type !== undefined) entry.type = type
          }
          w.callTimeline.push(entry)
          console.log(`Call-timeline-event ${JSON.stringify(entry)}`)
          try {
            realEmit(event, ...eventArgs)
            return
          } finally {
            snapshot(entry)
          }
        }
        realStart.call(this, stream)
      }
    }
  )
}

export let server: Server | undefined

export let browser: Browser | undefined

export const contexts: BrowserContext[] = []

// Test bodies require successful setup; cleanup may also run after failure.
export function ready<T>(resource: T | undefined, name: string): T {
  assert.ok(resource, `${name} setup did not complete`)
  return resource
}

before(async () => {
  ;[server, browser] = await Promise.all([startServer(), launchBrowser()])
})

after(async () => {
  await browser?.close()
  await server?.stop()
})

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()))
})

/** A page in its own browser context, like a separate person */
export async function newPage(
  init?: (() => void) | (() => void)[],
  on: Server = ready(server, 'server')
) {
  const context = await ready(browser, 'browser').newContext({
    baseURL: on.url
  })
  context.setDefaultTimeout(10_000)
  contexts.push(context)
  await context.addInitScript(record)
  for (const fn of Array.isArray(init) ? init : init ? [init] : [])
    await context.addInitScript(fn)
  return context.newPage()
}

export interface Room {
  page: Page
  name: string
  peerId: string
}

/** Opens a room page and waits until Join can be pressed */
/** Fix the id the page will pick, before it loads; returns that id */
export async function fixPageId(page: Page): Promise<string> {
  const id = randomUUID()
  await page.addInitScript((fixed) => {
    crypto.randomUUID = () => fixed
  }, id)
  return id
}

export async function openRoom(
  name: string,
  init?: (() => void) | (() => void)[],
  on?: Server
): Promise<Room> {
  const page = await newPage(init, on)
  // The page picks its own id with crypto.randomUUID; fixing it here tells
  // the test who the page is before it joins
  const peerId = await fixPageId(page)
  await page.goto(`/room/${encodeURIComponent(name)}`)
  await page.locator('#call:enabled').waitFor()
  return { page, name, peerId }
}

/** Presses Join and waits until the server has put the page in the room */
export async function join({ page, name, peerId }: Room) {
  const from = ready(server, 'server').output().length
  await page.click('#call')
  await ready(server, 'server').waitForOutput(
    `user: ${peerId} - joined: ${name}`,
    from
  )
}

/** Everything the room page shows, so tests can compare it whole */
export function controls(page: Page) {
  return page.evaluate(() => {
    const byId = (id: string) => document.getElementById(id) as HTMLElement
    const button = (id: string) => {
      const found = byId(id) as HTMLButtonElement
      return found.textContent + (found.disabled ? ' (disabled)' : '')
    }
    return {
      title: document.title,
      heading: byId('title').textContent,
      status: byId('status').textContent,
      mute: button('mute'),
      camera: button('camera'),
      call: button('call'),
      callEnds: byId('call').classList.contains('end'),
      removePhoto: !byId('remove-photo').hidden,
      photoInput: !(byId('photo') as HTMLInputElement).disabled,
      hint: byId('self-label').title,
      error: byId('error').hidden
        ? null
        : [...byId('error').children]
            .map((entry) => {
              const heading = entry.children[0] as Element | undefined
              const message = entry.children[1] as Element | undefined
              return `${heading?.textContent ?? ''}: ${message?.textContent ?? ''}`
            })
            .join(' | ')
    }
  })
}

export const beforeJoining = (room: string) => ({
  title: `Pinto | ${room}`,
  heading: `Join ${room}`,
  status: 'Press Join to start the call',
  mute: 'Mute',
  camera: 'Turn On Camera',
  call: 'Join',
  callEnds: false,
  removePhoto: false,
  photoInput: true,
  hint: 'Choose a photo to show instead of your video',
  error: null
})

export const inCall = (room: string, status: string) => ({
  ...beforeJoining(room),
  heading: `You are in ${room}`,
  status,
  call: 'Leave',
  callEnds: true
})

export const status = (page: Page) => () => page.textContent('#status')

/**
 * What a page's calls have received and sent so far, from the connection
 * statistics: packets for each kind, and video frames decoded.
 */
export function mediaFlow(page: Page) {
  return () =>
    page.evaluate(async () => {
      const flow = {
        audioReceived: 0,
        videoReceived: 0,
        framesDecoded: 0,
        audioSent: 0,
        videoSent: 0
      }
      for (const connection of window.recorded.peerConnections) {
        const stats = (await connection.getStats()).values() as Iterable<
          | {
              type: 'inbound-rtp'
              kind: string
              packetsReceived: number
              framesDecoded: number
            }
          | { type: 'outbound-rtp'; kind: string; packetsSent: number }
        >
        for (const stat of stats) {
          if (stat.type === 'inbound-rtp') {
            if (stat.kind === 'audio')
              flow.audioReceived += stat.packetsReceived
            if (stat.kind === 'video') {
              flow.videoReceived += stat.packetsReceived
              flow.framesDecoded += stat.framesDecoded
            }
          }
          if (stat.type === 'outbound-rtp') {
            if (stat.kind === 'audio') flow.audioSent += stat.packetsSent
            if (stat.kind === 'video') flow.videoSent += stat.packetsSent
          }
        }
      }
      return flow
    })
}

/**
 * The other people's videos: the kinds of track each one gets, and whether
 * frames have arrived.
 */
export function attendees(page: Page) {
  return () =>
    page.evaluate(() =>
      [...document.querySelectorAll('#attendees video')].map((node) => {
        const video = node as HTMLVideoElement
        const stream = video.srcObject as MediaStream
        const kinds = stream.getTracks().map((track) => track.kind)
        const playing = video.videoWidth > 0 ? 'playing' : 'waiting'
        return `${kinds.sort().join('+')} ${playing}`
      })
    )
}

/** The readyState of every track of every stream the page has captured */
export function allTrackStates(page: Page) {
  return () =>
    page.evaluate(() =>
      window.recorded.mediaStreams
        .flatMap((stream) => stream.getTracks())
        .map((track) => track.readyState)
    )
}

/** The readyState of every audio track the page has captured */
export function audioStates(page: Page) {
  return () =>
    page.evaluate(() =>
      window.recorded.mediaStreams
        .flatMap((stream) => stream.getAudioTracks())
        .map((track) => track.readyState)
    )
}

/** Whether the self view, and every open call, show the camera */
export function showsCamera(page: Page) {
  return page.evaluate(() => {
    const camera = window.recorded.media?.getVideoTracks()[0]
    const self = document.getElementById('self') as HTMLVideoElement
    const selfTrack = (self.srcObject as MediaStream).getVideoTracks()[0]
    const sent = window.recorded.peerConnections
      .filter((connection) => connection.signalingState !== 'closed')
      .map(
        (connection) =>
          connection
            .getSenders()
            .find((sender) => sender.track?.kind === 'video')?.track?.id ===
          camera?.id
      )
    return { self: selfTrack.id === camera?.id, sent }
  })
}

/** Colors of the self view at each [x, y] point of its 400 by 300 frame */
export function selfColors(page: Page, points: [number, number][]) {
  return () =>
    page.evaluate((points) => {
      const video = document.getElementById('self') as HTMLVideoElement
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const context = canvas.getContext('2d') as CanvasRenderingContext2D
      context.drawImage(video, 0, 0)
      return points.map(([x, y]) => {
        const [r, g, b, a] = context.getImageData(x, y, 1, 1).data
        if (a < 128) return 'nothing'
        if (r > 200 && g < 60 && b < 60) return 'red'
        if (b > 200 && r < 60 && g < 60) return 'blue'
        if (r < 60 && g < 60 && b < 60) return 'black'
        return `rgb(${String(r)}, ${String(g)}, ${String(b)})`
      })
    }, points)
}

/** An image file of one color */
export function image(color: string, width: number, height: number) {
  return {
    name: `${color}.svg`,
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}"><rect width="100%" height="100%" fill="${color}"/></svg>`
    )
  }
}

/** A plain call client in its own page: it speaks the room's call setup
 * messages directly, to call room pages the way another member's page does */
export async function openCaller(on?: Server) {
  const page = await newPage(undefined, on)
  await page.goto('/')
  await page.addScriptTag({ url: '/socket.io/socket.io.min.js' })
  await page.evaluate(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: true,
      audio: true
    })
    const id = crypto.randomUUID()
    const socket = io()
    const connections = new Map<string, RTCPeerConnection>()
    socket.on(
      'signal',
      (
        _from: string,
        message: {
          type: string
          connectionId: string
          sdp?: string
          candidate?: RTCIceCandidateInit
        }
      ) => {
        const connection = connections.get(message.connectionId)
        if (!connection) return
        if (message.type === 'answer' && message.sdp !== undefined) {
          void connection.setRemoteDescription({
            type: 'answer',
            sdp: message.sdp
          })
        }
        if (message.type === 'candidate' && message.candidate) {
          void connection.addIceCandidate(message.candidate).catch(() => null)
        }
      }
    )
    const caller: Window['caller'] = {
      id,
      stream,
      answered: new Set(),
      socket,
      call: (peerId, onStream) => {
        const connectionId = `mc_${crypto.randomUUID().replaceAll('-', '')}`
        const connection = new RTCPeerConnection({ iceServers: [] })
        connections.set(connectionId, connection)
        for (const track of stream.getTracks())
          connection.addTrack(track, stream)
        let offered = false
        const held: RTCIceCandidateInit[] = []
        const sendCandidate = (candidate: RTCIceCandidateInit) =>
          socket.emit('signal', id, peerId, {
            type: 'candidate',
            connectionId,
            candidate
          })
        connection.onicecandidate = (event) => {
          if (!event.candidate) return
          if (offered) sendCandidate(event.candidate.toJSON())
          else held.push(event.candidate.toJSON())
        }
        // Fires once for each track
        connection.ontrack = (event) => {
          caller.answered.add(connectionId)
          onStream?.(event.streams[0])
        }
        void connection
          .createOffer()
          .then((offer) => connection.setLocalDescription(offer))
          .then(() => {
            socket.emit('signal', id, peerId, {
              type: 'offer',
              connectionId,
              sdp: connection.localDescription?.sdp
            })
            offered = true
            // eslint-disable-next-line promise/always-return
            for (const candidate of held.splice(0)) sendCandidate(candidate)
          })
      }
    }
    window.caller = caller
    await new Promise<void>((resolve) =>
      socket.once('connect', () => {
        resolve()
      })
    )
  })
  return {
    page,
    call: (peerId: string) =>
      page.evaluate((peerId) => {
        window.caller.call(peerId)
      }, peerId),
    /** Joins a room, so it counts as a member when it calls */
    join: async (roomName: string) => {
      await page.evaluate(async (roomName) => {
        await window.caller.socket?.emitWithAck(
          'join-room',
          roomName,
          window.caller.id
        )
      }, roomName)
    },
    /** How many of its calls have been answered with a stream */
    answered: () => page.evaluate(() => window.caller.answered.size)
  }
}

/** Ids of callers whose calls the room page received */
export const incomingCalls = (page: Page): Promise<string[]> =>
  page.evaluate(() => window.incomingCalls)

/** Ids of callers whose incoming calls the room page closed */
export const closedCalls = (page: Page): Promise<string[]> =>
  page.evaluate(() => window.closedCalls)

/** Ids of callers whose incoming calls the room page answered */
export const answeredCalls = (page: Page): Promise<string[]> =>
  page.evaluate(() => window.answeredCalls)

/** Raw payloads of the join answers currently held, oldest first */
export const heldAnswers = (page: Page): Promise<unknown[][]> =>
  page.evaluate(() => window.heldJoinAnswers.map((held) => held.answer))

/** Incoming offers are recorded but never reach the page: it never hears of
 * the call, so the caller's attempt stays pending */
export function neverAnswerCalls() {
  window.incomingCalls = []
  window.recorded.onSocket.push((socket) => {
    const target = socket as unknown as {
      onevent: (packet: { data: unknown[] }) => void
    }
    const realOnevent = target.onevent
    target.onevent = function (packet) {
      const [event, from, message] = packet.data as [
        string,
        string,
        { type?: string } | undefined
      ]
      if (event === 'signal' && message?.type === 'offer') {
        window.incomingCalls.push(from)
        return
      }
      realOnevent.call(this, packet)
    }
  })
}
