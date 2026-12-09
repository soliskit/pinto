// @ts-check
// Camera, microphone and photo: capture, what peers receive, and their controls.
import { render } from './room-render.js'
import {
  cameraButton,
  muteButton,
  photoInput,
  removePhotoButton,
  selfVideo
} from './room-elements.js'
import { calls, state } from './room-state.js'
import { clearError, showError } from './room-errors.js'
import { removeCall } from './room-calls.js'

const DEFAULT_PHOTO = '/no-video.svg'

const PHOTO_CANVAS_WIDTH = 400

const PHOTO_CANVAS_HEIGHT = 300

const PHOTO_MAX_SIDE = 288

const PHOTO_REDRAW_INTERVAL_MS = 1000

// While the camera is off, peers see a photo drawn on a canvas
const canvas = document.createElement('canvas')

canvas.width = PHOTO_CANVAS_WIDTH

canvas.height = PHOTO_CANVAS_HEIGHT

const context = /** @type {CanvasRenderingContext2D} */ (
  canvas.getContext('2d')
)

const photoTrack = canvas.captureStream().getVideoTracks()[0]

export const photo = new Image()

photo.src = DEFAULT_PHOTO

// Like the photo track, a silent track stands in until the mic is captured
const silentTrack = new AudioContext()
  .createMediaStreamDestination()
  .stream.getAudioTracks()[0]

/** What peers receive: one video track (camera or photo) and one audio track (microphone or silence) */
export const outgoing = new MediaStream([photoTrack, silentTrack])

/** @type {MediaStreamTrack | undefined} */
let cameraTrack

/** @type {MediaStreamTrack | undefined} */
let micTrack

/** Per-device request versions retire grants after toggles or teardown */
let cameraRequest = 0

let micRequest = 0

/** Draws the photo centered, at most 288px on its longest side */
function drawPhoto() {
  if (!photo.complete || !photo.naturalWidth) return
  const scale = Math.min(
    1,
    PHOTO_MAX_SIDE / photo.width,
    PHOTO_MAX_SIDE / photo.height
  )
  const width = photo.width * scale
  const height = photo.height * scale
  context.clearRect(0, 0, canvas.width, canvas.height)
  context.drawImage(
    photo,
    (canvas.width - width) / 2,
    (canvas.height - height) / 2,
    width,
    height
  )
}

/** @param {string} src */
function setPhoto(src) {
  if (photo.src.startsWith('blob:')) URL.revokeObjectURL(photo.src)
  photo.src = src
  render()
}

/**
 * Sends a different video track to everyone, without renegotiating calls.
 *
 * @param {MediaStreamTrack} track
 */
function sendVideo(track) {
  for (const current of outgoing.getVideoTracks()) outgoing.removeTrack(current)
  outgoing.addTrack(track)
  selfVideo.srcObject = new MediaStream([track])
  for (const { call } of calls.values()) {
    const sender = call.peerConnection
      ?.getSenders()
      .find((each) => each.track?.kind === 'video')
    void sender?.replaceTrack(track).catch((/** @type {unknown} */ error) => {
      if (calls.get(call.peer)?.call !== call) return
      showError(
        'Call connection',
        `A media update failed. This call ended: ${errorReason(error)}`,
        call.connectionId
      )
      removeCall(call.peer)
    })
  }
}

/**
 * Sends an audio track to every call: the microphone or silence.
 *
 * @param {MediaStreamTrack} track
 */
function sendAudio(track) {
  for (const current of outgoing.getAudioTracks()) outgoing.removeTrack(current)
  outgoing.addTrack(track)
  for (const { call } of calls.values()) {
    const sender = call.peerConnection
      ?.getSenders()
      .find((each) => each.track?.kind === 'audio')
    void sender?.replaceTrack(track).catch((/** @type {unknown} */ error) => {
      if (calls.get(call.peer)?.call !== call) return
      showError(
        'Call connection',
        `A media update failed. This call ended: ${errorReason(error)}`,
        call.connectionId
      )
      removeCall(call.peer)
    })
  }
}

/** The message from a failed camera or microphone request */
/** @param {unknown} error */
export const errorReason = (error) =>
  error instanceof Error ? error.message : String(error)

/** Stops all capture and puts the placeholder tracks back */
export function stopCapture() {
  cameraRequest++
  micRequest++
  if (cameraTrack) cameraTrack.stop()
  cameraTrack = undefined
  if (micTrack) micTrack.stop()
  micTrack = undefined
  sendVideo(photoTrack)
  sendAudio(silentTrack)
}

/** Captures the camera when it is wanted, stops it when it is not */
export async function applyCamera() {
  const request = ++cameraRequest
  const serial = state.joinSerial
  if (state.cameraOn) {
    if (!cameraTrack || cameraTrack.readyState === 'ended') {
      try {
        const media = await navigator.mediaDevices.getUserMedia({
          video: true
        })
        if (serial !== state.joinSerial || request !== cameraRequest) {
          // Leave, a new Join or a toggle retired this request
          media.getVideoTracks()[0].stop()
          return
        }
        cameraTrack = media.getVideoTracks()[0]
        cameraTrack.addEventListener('ended', showEndedCamera)
      } catch (error) {
        if (serial !== state.joinSerial || request !== cameraRequest) return
        state.cameraOn = false
        showError(
          'Camera and microphone',
          `Pinto can't reach your camera or microphone: ${errorReason(error)}`
        )
        render()
        return
      }
    }
    sendVideo(cameraTrack)
  } else {
    sendVideo(photoTrack)
    if (cameraTrack) cameraTrack.stop()
    cameraTrack = undefined
  }
}

/**
 * Shows the camera as off when its capture ended without the controls: the
 * device went away, or something else stopped the track. Peers get the photo
 * again. A track the controls stopped is already forgotten, so it never
 * counts here.
 */
function showEndedCamera() {
  if (cameraTrack?.readyState !== 'ended') return
  cameraTrack = undefined
  state.cameraOn = false
  sendVideo(photoTrack)
  render()
}

/**
 * Shows the microphone as muted when its capture ended without the controls,
 * as the camera does. Peers get silence from the placeholder, and Unmute
 * captures again. A track the controls stopped is already forgotten.
 */
function showEndedMic() {
  if (micTrack?.readyState !== 'ended') return
  micTrack = undefined
  state.muted = true
  sendAudio(silentTrack)
  render()
}

/** Captures the microphone when it is wanted, stops it when it is not */
export async function applyMic() {
  const request = ++micRequest
  const serial = state.joinSerial
  if (state.muted) {
    if (micTrack) micTrack.stop()
    micTrack = undefined
    sendAudio(silentTrack)
    return
  }
  if (!micTrack || micTrack.readyState === 'ended') {
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (serial !== state.joinSerial || request !== micRequest) {
        // Leave, a new Join or a toggle retired this request
        media.getAudioTracks()[0].stop()
        return
      }
      micTrack = media.getAudioTracks()[0]
      micTrack.addEventListener('ended', showEndedMic)
    } catch (error) {
      if (serial !== state.joinSerial || request !== micRequest) return
      state.muted = true
      showError(
        'Camera and microphone',
        `Pinto can't reach your camera or microphone: ${errorReason(error)}`
      )
      render()
      return
    }
  }
  sendAudio(micTrack)
}

photo.addEventListener('load', () => {
  // A photo that decodes ends the warning for one that did not
  clearError('Photo')
  drawPhoto()
})

photo.addEventListener('error', () => {
  showError(
    'Photo',
    "Pinto can't show that photo: the file could not be decoded. The last photo shown stays on the call."
  )
})

// A canvas only produces frames when painted, so keep painting while the
// photo is on a call for peers who join later. A track stopped from script
// fires no ended event, so the same tick also looks for a camera or
// microphone that ended. Outside a room there is no peer and no capture, so
// nothing ticks at all.
setInterval(() => {
  if (!state.joined) return
  if (!state.cameraOn) drawPhoto()
  showEndedCamera()
  showEndedMic()
}, PHOTO_REDRAW_INTERVAL_MS)

selfVideo.srcObject = new MediaStream([photoTrack])

muteButton.addEventListener('click', () => {
  void (async () => {
    state.muted = !state.muted
    if (state.joined) await applyMic()
    render()
  })()
})

cameraButton.addEventListener('click', () => {
  void (async () => {
    state.cameraOn = !state.cameraOn
    if (state.joined) await applyCamera()
    render()
  })()
})

photoInput.addEventListener('change', () => {
  const file = photoInput.files?.[0]
  if (file) setPhoto(URL.createObjectURL(file))
  photoInput.value = ''
})

removePhotoButton.addEventListener('click', () => {
  setPhoto(DEFAULT_PHOTO)
})
