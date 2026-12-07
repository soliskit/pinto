// @ts-check
// The room page entry: loads each module in order and starts the page.
import './room-calls.js'
import './room-media.js'
import { showError } from './room-errors.js'
import { render } from './room-render.js'
import { state } from './room-state.js'
import { roomLockSupported } from './room-admission.js'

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
