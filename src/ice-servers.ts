export interface IceServer {
  urls: string | string[]
  username?: string
  credential?: string
}

const PUBLIC_STUN: IceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }]
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN

let cache: { servers: IceServer[]; expiresAt: number } | undefined
let inFlight: Promise<IceServer[]> | undefined

/**
 * STUN and TURN servers for the browser's RTCPeerConnection. With Twilio
 * credentials set, returns Twilio's servers, which include TURN relays so
 * calls also connect on strict networks. Otherwise, or if Twilio fails or
 * does not answer within 5 seconds, falls back to a public STUN server.
 * Concurrent cold calls share one upstream fetch.
 */
export async function getIceServers(): Promise<IceServer[]> {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) return PUBLIC_STUN
  if (cache && cache.expiresAt > performance.now()) return cache.servers
  inFlight ??= fetchIceServers().finally(() => (inFlight = undefined))
  return inFlight
}

async function fetchIceServers(): Promise<IceServer[]> {
  // Called only with both credentials set; guard again so the types agree.
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) return PUBLIC_STUN
  try {
    const credentials = Buffer.from(
      `${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`
    ).toString('base64')
    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Tokens.json`,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${credentials}` },
        signal: AbortSignal.timeout(5000)
      }
    )
    if (!response.ok) {
      throw Error(`Twilio responded with ${String(response.status)}`)
    }
    const token = (await response.json()) as {
      ice_servers: IceServer[]
      ttl: string
    }
    const servers: IceServer[] = token.ice_servers.map(
      ({ urls, username, credential }) => ({
        urls,
        ...(username === undefined ? {} : { username }),
        ...(credential === undefined ? {} : { credential })
      })
    )
    // An empty answer gives calls no relay candidates, so treat it as a
    // failure and fall back instead of caching it as a good answer
    if (servers.length === 0) {
      throw Error('Twilio returned no ICE servers')
    }
    // TURN credentials expire after `ttl` seconds, so refresh at half of it
    cache = { servers, expiresAt: performance.now() + Number(token.ttl) * 500 }
    return servers
  } catch (error) {
    console.error('Could not get ICE servers from Twilio', error)
    return PUBLIC_STUN
  }
}

/**
 * The missing setting's name when exactly one Twilio variable is set, so
 * startup can refuse a half-configured deployment instead of silently
 * behaving as if no Twilio configuration existed.
 */
export function missingTwilioSetting(): string | undefined {
  if (TWILIO_ACCOUNT_SID && !TWILIO_AUTH_TOKEN) return 'TWILIO_AUTH_TOKEN'
  if (TWILIO_AUTH_TOKEN && !TWILIO_ACCOUNT_SID) return 'TWILIO_ACCOUNT_SID'
  return undefined
}
