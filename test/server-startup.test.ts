import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

/** Child exits itself when its stdin closes; coverage flushes on that exit. */
const exitWithParent =
  'data:text/javascript,process.stdin.on("end",()=>process.exit()).resume()'

/** Loopback starts down in a fresh network namespace; bring it up. */
const LO_UP = `python3 -c "import socket,fcntl,struct; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); ifr=struct.pack('16sH14s',b'lo',0,b''); res=fcntl.ioctl(s,0x8913,ifr); flags=struct.unpack('16sH14s',res)[1]; fcntl.ioctl(s,0x8914,struct.pack('16sH14s',b'lo',flags|1,b''))"`

function namespacesAvailable(): boolean {
  const check = spawnSync('unshare', ['-Urn', 'true'], { stdio: 'ignore' })
  return check.status === 0
}

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', () => {
      resolve(false)
    })
    probe.once('listening', () =>
      probe.close(() => {
        resolve(true)
      })
    )
    probe.listen(port, '0.0.0.0')
  })
}

interface Probe {
  output: () => string
  exited: Promise<number | null>
  stop: () => Promise<void>
}

/**
 * Runs src/index.ts with the given environment and extra --import hooks,
 * capturing its output. Namespace choices mirror default-ports.test.ts:
 * 'user-net-root' maps root inside (privileged binds work), 'user-net'
 * leaves the process unprivileged inside (low ports fail with EACCES).
 */
function startProbe(
  env: NodeJS.ProcessEnv,
  imports: string[] = [],
  namespace: 'none' | 'user-net' | 'user-net-root' = 'none'
): Probe {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TWILIO_ACCOUNT_SID: '',
    TWILIO_AUTH_TOKEN: '',
    ...env
  }
  delete childEnv.NODE_TEST_CONTEXT
  const nodeArgs = [...imports.flatMap((i) => ['--import', i]), 'src/index.ts']
  const quoted = nodeArgs.map((a) => `'${a}'`).join(' ')
  const command = namespace === 'none' ? process.execPath : 'unshare'
  const args =
    namespace === 'none'
      ? nodeArgs
      : namespace === 'user-net-root'
        ? [
            '-Urn',
            'bash',
            '-c',
            `${LO_UP} && exec ${process.execPath} ${quoted}`
          ]
        : ['-Un', process.execPath, ...nodeArgs]
  const child = spawn(command, args, {
    cwd: root,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (data: string) => {
    output += data
  })
  child.stderr.setEncoding('utf8').on('data', (data: string) => {
    output += data
  })
  const exited = new Promise<number | null>((resolve) =>
    child.on('exit', (code) => {
      resolve(code)
    })
  )
  return {
    output: () => output,
    exited,
    async stop() {
      child.stdin.end()
      await exited
    }
  }
}

async function waitForOutput(probe: Probe, text: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!probe.output().includes(text) && Date.now() < deadline) {
    await sleep(20)
  }
  assert.ok(
    probe.output().includes(text),
    `server never printed "${text}". Output:\n${probe.output()}`
  )
}

/** Binds 443 wherever this runner permits it, in a namespace otherwise. */
async function defaultPortNamespace(): Promise<'none' | 'user-net-root'> {
  if (await canBind(443)) return 'none'
  if (!namespacesAvailable()) {
    assert.fail('cannot bind 443 directly and user namespaces are unavailable')
  }
  return 'user-net-root'
}

void test('PORT unset falls back to the default port 443', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.PORT
  const probe = startProbe(env, [exitWithParent], await defaultPortNamespace())
  await waitForOutput(probe, 'Pinto listening on http://localhost:443')
  assert.match(probe.output(), /PORT is not set, using the default port 443\./)
  await probe.stop()
})

void test('an empty PORT also falls back to the default port 443', async () => {
  const probe = startProbe(
    { PORT: '' },
    [exitWithParent],
    await defaultPortNamespace()
  )
  await waitForOutput(probe, 'Pinto listening on http://localhost:443')
  assert.match(probe.output(), /PORT is not set, using the default port 443\./)
  await probe.stop()
})

void test('a non-numeric PORT is refused with its own message', async () => {
  const probe = startProbe({ PORT: 'abc' })
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /PORT=abc is not a port number/)
})

void test('a PORT of zero is refused with its own message', async () => {
  const probe = startProbe({ PORT: '0' })
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /PORT=0 is not a port number/)
})

void test('a PORT above the range is refused with its own message', async () => {
  const probe = startProbe({ PORT: '70000' })
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /PORT=70000 is not a port number/)
})

void test('an occupied port is refused with its own message', async () => {
  const blocker = net.createServer()
  await new Promise<void>((resolve) => blocker.listen(0, '0.0.0.0', resolve))
  const { port } = blocker.address() as net.AddressInfo
  try {
    const probe = startProbe({ PORT: String(port) })
    assert.equal(await probe.exited, 1)
    assert.match(
      probe.output(),
      new RegExp(`port ${String(port)}: the port is already in use`)
    )
  } finally {
    await new Promise<void>((resolve) =>
      blocker.close(() => {
        resolve()
      })
    )
  }
})

void test('a port the server may not bind is refused with its own message', async () => {
  // Whether a low port really fails with EACCES depends on the runner
  // (user namespaces or privileged binds are not available everywhere), so
  // the hook raises the real errno-shaped error from listen itself. The
  // error handler in src sees the same object either way.
  const hook =
    'data:text/javascript,' +
    'import net from "node:net";' +
    'const real = net.Server.prototype.listen;' +
    'net.Server.prototype.listen = function (...args) {' +
    ' if (args[0] === 443) {' +
    '  const e = new Error("listen EACCES: permission denied 0.0.0.0:443");' +
    '  e.code = "EACCES";' +
    '  process.nextTick(() => this.emit("error", e));' +
    '  return this };' +
    ' return real.apply(this, args) };'
  const probe = startProbe({ PORT: '443' }, [hook])
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /port 443: permission denied/)
})

void test('a listen failure with no message of its own crashes the server', async () => {
  // Exhaust the child's file descriptors exactly when it opens its listen
  // socket: a real EMFILE from listen, neither EACCES nor EADDRINUSE, so
  // the error handler's rethrow path runs. The hook closes its descriptors
  // after the crash so the coverage write at exit still has one.
  const hook =
    'data:text/javascript,' +
    'import fs from "node:fs"; import net from "node:net";' +
    'const fds=[]; const real = net.Server.prototype.listen;' +
    'net.Server.prototype.listen = function (...args) {' +
    ' try { for (;;) fds.push(fs.openSync("/dev/null","r")) } catch {}' +
    ' return real.apply(this, args) };' +
    'process.on("uncaughtException",(e)=>{' +
    ' console.error("LISTEN-FAIL:"+e.code);' +
    ' for (const fd of fds) try { fs.closeSync(fd) } catch {}' +
    ' process.exit(1) });'
  const probe = startProbe({ PORT: '18883' }, [hook])
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /LISTEN-FAIL:EMFILE/)
})
