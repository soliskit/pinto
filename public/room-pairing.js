// @ts-check
// The pairing (PeerJS) connection, created from the server config.
import { config } from './room-config.js'

/** @typedef {import('./room-state.js').MediaConnection} MediaConnection */

const secure = location.protocol === 'https:'

/**
 * PeerJS call can return undefined while disconnected or without a stream.
 * @type {Omit<import('peerjs').Peer, 'call'> & { call: (peerId: string, stream: MediaStream) => MediaConnection | undefined }}
 */
export const peer = new Peer({
  host: location.hostname,
  port: Number(location.port) || (secure ? 443 : 80),
  secure,
  path: '/',
  config: { iceServers: config.iceServers }
})
