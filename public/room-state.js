// @ts-check
// State shared between the room page modules.

/** @typedef {import('./room-call.js').Call} Call */

/**
 * The values several room page modules read and write.
 * - roomPhase: admission phase: leave (outside the room), pending (Join
 *   clicked, roster answer in flight), joined (roster answered), lost (room
 *   connection down; a fresh Join click starts over), blocked (another tab
 *   holds this room name), unsupported (no Web Locks API)
 * - rosterLoaded: false until the server answers our join with the room roster
 * - joinSerial: increments on every Join and Leave, retiring older join attempts
 * - roomEpoch: increments when the room connection session changes or ends;
 *   work from an older session is dropped on sight
 * - socketOpened: true once the room connection has opened for the first
 *   time; Join stays disabled until then
 * - configReady: true once the server's connection settings landed; Join
 *   stays disabled until then, so a failed config leaves Join disabled
 * @type {{ cameraOn: boolean, muted: boolean, joined: boolean, rosterLoaded: boolean, joinSerial: number, roomEpoch: number, roomPhase: 'leave' | 'pending' | 'joined' | 'lost' | 'blocked' | 'unsupported', socketOpened: boolean, configReady: boolean }}
 */
export const state = {
  cameraOn: false,
  muted: false,
  joined: false,
  rosterLoaded: false,
  joinSerial: 0,
  roomEpoch: 0,
  roomPhase: 'leave',
  socketOpened: false,
  configReady: false
}

// One final literal slash in the address is link formatting, not part of
// the name; an encoded slash (%2F) is not stripped and stays invalid
export const roomName = decodeURIComponent(
  location.pathname.slice('/room/'.length).replace(/\/$/, '')
)

/** @type {Map<string, { call: Call, video: HTMLVideoElement, timer: ReturnType<typeof setTimeout>, retry: boolean }>} */
export const calls = new Map()

/** Closed calls awaiting the server's room-departure cause, at most one per member.
 * @type {Map<string, string>} */
export const closedRoomCalls = new Map()

/** Member ids the server says are in the room; only these are called or answered */
export const roomPeers = new Set()

/** The join epoch the server announced for each member; a rejoined member
 * carries a new epoch, so a kept call from its earlier session is known to
 * be one-sided. @type {Map<string, unknown>} */
export const memberSessions = new Map()

/** Calls that arrived while the roster answer was still on its way */
export const earlyCalls = /** @type {Call[]} */ ([])

// One tab holds a room at a time within a storage partition, under the same
// normalized name the server joins by (src/index.ts trims and lowercases)
export const roomKey = roomName.trim().toLowerCase()
