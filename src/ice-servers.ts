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
  inFlight ??= fetchIceServers(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN).finally(
    () => (inFlight = undefined)
  )
  return inFlight
}

// Called only from getIceServers once both credentials are known set.
async function fetchIceServers(
  sid: string,
  authToken: string
): Promise<IceServer[]> {
  try {
    const credentials = Buffer.from(`${sid}:${authToken}`).toString('base64')
    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Tokens.json`,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${credentials}` },
        // Ask for a one-hour token lifetime, so the credential and the
        // refresh deadline below agree on how long it lasts
        body: new URLSearchParams({ Ttl: '3600' }),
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
    // TURN credentials expire after `ttl` seconds, so refresh at half of
    // it. A missing or non-numeric ttl refreshes on a short fixed deadline
    // instead of poisoning the deadline arithmetic with NaN.
    const ttl = Number(token.ttl)
    cache = {
      servers,
      expiresAt: performance.now() + (Number.isFinite(ttl) ? ttl * 500 : 30_000)
    }
    return servers
  } catch (error) {
    console.error('Could not get ICE servers from Twilio', error)
    // Calls keep working on the public STUN server while Twilio is
    // unreachable, and caching the fallback briefly keeps a busy server
    // from sending one upstream fetch per call
    cache = { servers: PUBLIC_STUN, expiresAt: performance.now() + 60_000 }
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
