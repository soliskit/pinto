import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import net from 'node:net'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { reportDefaultPortListener } from './default-port-listener.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

/**
 * Runs the default-port fallback helpers at full fidelity wherever this
 * process can bind 80/443 directly, and inside a user+network namespace
 * whenever the direct bind probe fails, whether the ports are denied to
 * the process or already occupied. Either way the helpers' own
 * assertions are unchanged: the same server, the same browser, the same
 * dialed-URL and status checks. A runner where neither path works fails
 * loudly instead of skipping.
 */
type BindProbe = 'ok' | 'EADDRINUSE' | 'EACCES' | 'EPERM' | 'other'

function canBind(port: number): Promise<BindProbe> {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', (error: NodeJS.ErrnoException) => {
      const { code } = error
      resolve(
        code === 'EADDRINUSE' || code === 'EACCES' || code === 'EPERM'
          ? code
          : 'other'
      )
    })
    probe.once('listening', () =>
      probe.close(() => {
        resolve('ok')
      })
    )
    probe.listen(port, '0.0.0.0')
  })
}

function probeNamespaces(): { available: boolean; detail: string } {
  const check = spawnSync('unshare', ['-Urn', 'true'], {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe']
  })
  if (check.status === 0) return { available: true, detail: 'ok' }
  const error = check.error as NodeJS.ErrnoException | undefined
  if (error?.code === 'ENOENT')
    return { available: false, detail: 'missing command' }
  if (error?.code === 'EACCES' || error?.code === 'EPERM')
    return { available: false, detail: 'permission denied on launch' }
  if (error) return { available: false, detail: 'other launch error' }
  if (check.signal) return { available: false, detail: 'terminated by signal' }
  const category = /operation not permitted|permission denied/i.test(
    check.stderr
  )
    ? 'permission denied'
    : 'other'
  return {
    available: false,
    detail: `exit ${String(check.status)} (${category})`
  }
}

/** Loopback starts down in a fresh network namespace; bring it up. */
const LO_UP = `python3 -c "import socket,fcntl,struct; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); ifr=struct.pack('16sH14s',b'lo',0,b''); res=fcntl.ioctl(s,0x8913,ifr); flags=struct.unpack('16sH14s',res)[1]; fcntl.ioctl(s,0x8914,struct.pack('16sH14s',b'lo',flags|1,b''))"`

function run(script: string): { status: number | null; output: string } {
  const direct = spawnSync('node', [script], {
    cwd: root,
    encoding: 'utf8',
    timeout: 90_000,
    maxBuffer: 4 * 1024 * 1024
  })
  return {
    status: direct.status,
    output: `${direct.stdout}\n${direct.stderr}`
  }
}

function runInNamespace(script: string): {
  status: number | null
  output: string
} {
  const wrapped = spawnSync(
    'unshare',
    ['-Urn', 'bash', '-c', `${LO_UP} && node ${script}`],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024
    }
  )
  return {
    status: wrapped.status,
    output: `${wrapped.stdout}\n${wrapped.stderr}`
  }
}

let directPorts: boolean | undefined
async function runner(): Promise<
  (script: string) => {
    status: number | null
    output: string
  }
> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    let port80: BindProbe | 'not probed' = 'not probed'
    let port443: BindProbe | 'not probed' = 'not probed'
    if (directPorts === undefined) {
      port80 = await canBind(80)
      if (port80 === 'ok') port443 = await canBind(443)
      directPorts = port80 === 'ok' && port443 === 'ok'
    }
    if (directPorts) return retryingWhenNothingRan(run)
    if (port443 === 'EADDRINUSE') reportDefaultPortListener()
    const namespace = probeNamespaces()
    if (namespace.available) return retryingWhenNothingRan(runInNamespace)
    console.error(
      `Default-port probe ${String(attempt)} of 3: no direct 80/443 bind and no user namespace (80: ${port80}; 443: ${port443}; namespace: ${namespace.detail})`
    )
    directPorts = undefined
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  assert.fail(
    'this runner allows neither a direct 80/443 bind nor user namespaces'
  )
}

type Run = (script: string) => { status: number | null; output: string }

/**
 * A helper that fails before printing any marker line never reached its own
 * assertions: the process or the namespace did not start. That is a runner
 * hiccup, so it gets two more attempts, and every attempt's status and
 * output is logged so a persistent cause is visible. A helper that printed a
 * marker, pass or fail, is never retried.
 */
function retryingWhenNothingRan(each: Run): Run {
  return (script) => {
    let result = each(script)
    for (
      let attempt = 1;
      attempt < 3 && result.status !== 0 && !/FALLBACK-/.test(result.output);
      attempt++
    ) {
      console.error(
        `Default-port helper ${script} did not start (status ${String(result.status)}), retrying`,
        result.output.slice(0, 2000)
      )
      result = each(script)
    }
    return result
  }
}

void test(
  'the server listens on port 443 when PORT is not configured',
  { timeout: 90_000 },
  async () => {
    const { status, output } = (await runner())(
      'test/default-port-server.helper.mjs'
    )
    assert.match(output, /FALLBACK-443-HTTP 200/, output)
    assert.equal(status, 0, output)
  }
)

void test(
  'the room page connects on the default port when the URL has none',
  { timeout: 90_000 },
  async () => {
    const { status, output } = (await runner())(
      'test/default-port-client.helper.mjs'
    )
    assert.match(
      output,
      /FALLBACK-80-WS ws:\/\/127\.0\.0\.1\/socket\.io\//,
      output
    )
    assert.equal(status, 0, output)
  }
)

void test(
  'the room page connects with wss on the default port over HTTPS',
  { timeout: 90_000 },
  async () => {
    const { status, output } = (await runner())(
      'test/default-port-https-client.helper.mjs'
    )
    assert.match(
      output,
      /FALLBACK-443-WSS wss:\/\/127\.0\.0\.1\/socket\.io\//,
      output
    )
    assert.equal(status, 0, output)
  }
)
