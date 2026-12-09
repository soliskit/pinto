// @ts-check
// Draws the page from the room state.
import { ordinal } from './ordinal.js'
import { roomName, state } from './room-state.js'
import {
  attendees,
  callButton,
  cameraButton,
  muteButton,
  photoInput,
  removePhotoButton,
  selfLabel,
  status,
  title
} from './room-elements.js'
import { photo } from './room-media.js'

export function render() {
  document.title = `Pinto | ${roomName}`
  // Only a confirmed admission shows membership: during a pending join the
  // toggle already reads joined so a second click can Leave, but the title
  // waits for the server's roster answer
  title.textContent =
    state.roomPhase === 'joined' ? `You are in ${roomName}` : `Join ${roomName}`
  status.textContent =
    state.roomPhase === 'pending'
      ? 'Joining...'
      : state.roomPhase === 'joined'
        ? `${ordinal(attendees.childElementCount + 1)} in the room`
        : state.roomPhase === 'lost'
          ? 'Connection lost - press Join to rejoin'
          : state.roomPhase === 'blocked'
            ? 'This room is open in another tab'
            : state.roomPhase === 'unsupported'
              ? 'This browser cannot join a room'
              : 'Press Join to start the call'
  muteButton.textContent = state.muted ? 'Unmute' : 'Mute'
  muteButton.disabled = false
  cameraButton.textContent = state.cameraOn
    ? 'Turn Off Camera'
    : 'Turn On Camera'
  cameraButton.disabled = false
  photoInput.disabled = state.cameraOn
  selfLabel.title = state.cameraOn
    ? ''
    : 'Choose a photo to show instead of your video'
  removePhotoButton.hidden = state.cameraOn || !photo.src.startsWith('blob:')
  callButton.textContent = state.joined ? 'Leave' : 'Join'
  callButton.classList.toggle('end', state.joined)
  // Joining waits for the room connection to open once and for the
  // connection settings to land; Leave never waits
  callButton.disabled =
    (!state.joined && (!state.socketOpened || !state.configReady)) ||
    state.roomPhase === 'blocked' ||
    state.roomPhase === 'unsupported'
}
