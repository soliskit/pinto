// @ts-check
// The server config: request, shortened test timings and the timing constants.

/**
 * One timing from the server config, or the fallback when the value is
 * missing or not a positive finite number of milliseconds.
 * @param {unknown} configJson
 * @param {'joinRetryMs' | 'requestTimeoutMs' | 'reconnectDelayMs' | 'transportRetryDelayMs' | 'transportRetryDelayMaxMs' | 'pendingCallTimeoutMs'} key
 * @param {number} fallback
 */
function configTiming(configJson, key, fallback) {
  if (typeof configJson !== 'object' || configJson === null) return fallback
  if (!('timings' in configJson)) return fallback
  const timings = configJson.timings
  if (typeof timings !== 'object' || timings === null) return fallback
  if (!(key in timings)) return fallback
  const value = /** @type {unknown} */ (Reflect.get(timings, key))
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback
}

// The whole /config exchange - request and response body - is bounded.
// 10 s leaves room for the server's own 5 s relay-fetch fallback plus
// network margin; it is a budget, not a delivery guarantee for every
// network.
const CONFIG_REQUEST_TIMEOUT_MS = 10_000

const configController = new AbortController()

const configTimer = setTimeout(() => {
  configController.abort()
}, CONFIG_REQUEST_TIMEOUT_MS)

/** @type {unknown} */
let configJson

try {
  const configResponse = await fetch('/config', {
    signal: configController.signal
  })
  if (!configResponse.ok) {
    throw Error(
      `Connection settings could not be loaded (${String(configResponse.status)}).`
    )
  }
  configJson = await configResponse.json()
} catch (error) {
  // Only this controller's own timeout is relabeled; every other failure
  // (HTTP status, bad JSON, network) keeps its original error.
  if (configController.signal.aborted) {
    throw Error(
      'Connection settings could not be loaded (no answer within 10 seconds).',
      { cause: error }
    )
  }
  throw error
} finally {
  clearTimeout(configTimer)
}

export const config = /** @type {{ iceServers: RTCIceServer[] }} */ (configJson)

// Test suites can ask the server for shortened timings; production serves
// none and the page keeps the fallback values.
export const JOIN_RETRY_DELAY_MS = configTiming(
  configJson,
  'joinRetryMs',
  2_000
)

export const REQUEST_TIMEOUT_MS = configTiming(
  configJson,
  'requestTimeoutMs',
  5_000
)

export const PEER_RECONNECT_DELAY_MS = configTiming(
  configJson,
  'reconnectDelayMs',
  5_000
)

export const TRANSPORT_RETRY_DELAY_MS = configTiming(
  configJson,
  'transportRetryDelayMs',
  1_000
)

export const TRANSPORT_RETRY_DELAY_MAX_MS = configTiming(
  configJson,
  'transportRetryDelayMaxMs',
  5_000
)

// A call that never reaches a working connection ends visibly after this.
// 30 s covers the auto-answer plus connection setup with slow-network margin;
// it is a starting value, not a measured limit.
export const PENDING_CALL_TIMEOUT_MS = configTiming(
  configJson,
  'pendingCallTimeoutMs',
  30_000
)
