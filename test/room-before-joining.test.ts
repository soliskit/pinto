// Room page checks before the person joins: controls, camera, microphone and photo.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, test } from 'node:test'
import { eventually } from './helpers.ts'
import {
  audioStates,
  beforeJoining,
  controls,
  image,
  inCall,
  join,
  openRoom,
  selfColors,
  showsCamera,
  withoutCamera
} from './room-fixtures.ts'

void describe('before joining', () => {
  void test('shows the room name and lets you join', async () => {
    const { page } = await openRoom('Team 1-b')
    assert.deepEqual(await controls(page), beforeJoining('Team 1-b'))
    assert.deepEqual(await showsCamera(page), { self: false, sent: [] })
  })

  void test('Mute turns the microphone off, and Unmute on again', async () => {
    const room = await openRoom('mute')

    // Before joining, Mute chooses how you join; nothing is captured yet
    await room.page.click('#mute')
    assert.deepEqual(await controls(room.page), {
      ...beforeJoining('mute'),
      mute: 'Unmute'
    })
    assert.deepEqual(await audioStates(room.page)(), [])

    // Joining muted captures no microphone, and the one-second look for an
    // ended microphone finds none without failing
    const errors: Error[] = []
    room.page.on('pageerror', (error) => errors.push(error))
    await join(room)
    assert.deepEqual(await audioStates(room.page)(), [])
    await sleep(1_500)
    assert.deepEqual(errors, [])

    // Unmute captures it, Mute stops it
    await room.page.click('#mute')
    await eventually(audioStates(room.page), ['live'], 3_000)
    await room.page.click('#mute')
    await eventually(audioStates(room.page), ['ended'], 3_000)

    // Unmute replaces the stopped microphone with a live track
    await room.page.click('#mute')
    await eventually(audioStates(room.page), ['ended', 'live'], 3_000)
  })

  void test('Turn On Camera shows the camera, and Turn Off Camera the photo again', async () => {
    const room = await openRoom('camera')

    // Before joining, the button chooses whether you join with the camera
    // on; the camera itself stays off until then
    await room.page.click('#camera')
    assert.deepEqual(await controls(room.page), {
      ...beforeJoining('camera'),
      camera: 'Turn Off Camera',
      photoInput: false,
      hint: ''
    })
    assert.deepEqual(await showsCamera(room.page), { self: false, sent: [] })

    // Joining with the camera on captures it and shows it
    await join(room)
    await eventually(() => showsCamera(room.page), { self: true, sent: [] })

    await room.page.click('#camera')
    assert.deepEqual(await showsCamera(room.page), { self: false, sent: [] })
  })

  void test('announces status and errors, and names the self video', async () => {
    const room = await openRoom('announce', withoutCamera)

    // Live regions announce changes: status politely, errors assertively
    assert.equal(await room.page.getAttribute('#status', 'role'), 'status')
    assert.equal(await room.page.getAttribute('#error', 'role'), 'alert')

    // The self video has an accessible name
    assert.equal(
      await room.page.getAttribute('#self', 'aria-label'),
      'Your video'
    )

    // An error entry is a heading plus a paragraph, leaving one h1
    await join(room)
    await room.page.locator('#error:not([hidden])').waitFor()
    assert.equal(await room.page.locator('h1').count(), 1)
    assert.equal(await room.page.locator('#error h2').count(), 1)
    assert.equal(await room.page.locator('#error p').count(), 1)
    assert.match(
      (await room.page.locator('#error h2').textContent()) ?? '',
      /Camera and microphone/
    )
  })

  void test('without a camera, says why and still lets you join', async () => {
    const room = await openRoom('no camera', withoutCamera)

    // Nothing is captured before Join, so there is no error yet
    assert.deepEqual(await controls(room.page), beforeJoining('no camera'))

    // The failure shows when joining tries to capture, and joining works
    await join(room)
    await eventually(() => controls(room.page), {
      ...inCall('no camera', '1st in the room'),
      mute: 'Unmute',
      error:
        "Camera and microphone: Pinto can't reach your camera or microphone: Permission denied"
    })
  })

  void test('camera denial when joining keeps the mic and shows camera off', async () => {
    const room = await openRoom('camera-denied', () => {
      const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
        navigator.mediaDevices
      )
      navigator.mediaDevices.getUserMedia = (constraints) =>
        constraints?.video
          ? Promise.reject(
              new DOMException('Permission denied', 'NotAllowedError')
            )
          : getUserMedia(constraints)
    })
    await room.page.click('#camera')
    await join(room)
    await eventually(() => controls(room.page), {
      ...inCall('camera-denied', '1st in the room'),
      error:
        "Camera and microphone: Pinto can't reach your camera or microphone: Permission denied"
    })
    await eventually(audioStates(room.page), ['live'], 3_000)
    assert.deepEqual(await showsCamera(room.page), { self: false, sent: [] })
  })

  void test('a chosen photo shows instead of the placeholder until removed', async () => {
    const { page } = await openRoom('photo')
    const placeholder = selfColors(page, [
      [200, 150],
      [60, 10],
      [10, 10]
    ])
    await eventually(placeholder, ['black', 'black', 'nothing'])

    // A wide photo shrinks to 288 by 144, in the middle of the frame
    await page.setInputFiles('#photo', image('red', 1000, 500))
    const wide = selfColors(page, [
      [200, 150],
      [57, 150],
      [343, 150],
      [55, 150],
      [345, 150],
      [200, 79],
      [200, 221],
      [200, 77],
      [200, 223]
    ])
    await eventually(wide, [
      ...['red', 'red', 'red', 'nothing', 'nothing'],
      ...['red', 'red', 'nothing', 'nothing']
    ])
    assert.equal((await controls(page)).removePhoto, true)
    // So the same file can be chosen again
    assert.equal(await page.inputValue('#photo'), '')

    // A small photo keeps its size, 100 by 50
    await page.setInputFiles('#photo', image('blue', 100, 50))
    const small = selfColors(page, [
      [200, 150],
      [151, 150],
      [149, 150],
      [200, 124]
    ])
    await eventually(small, ['blue', 'blue', 'nothing', 'nothing'])

    // A tall photo shrinks to 48 by 288, so the height limits it too
    await page.setInputFiles('#photo', image('red', 100, 600))
    const tall = selfColors(page, [
      [200, 150],
      [177, 150],
      [175, 150],
      [225, 150],
      [200, 7],
      [200, 5]
    ])
    await eventually(tall, [
      ...['red', 'red', 'nothing', 'nothing', 'red', 'nothing']
    ])

    await page.click('#remove-photo')
    await eventually(placeholder, ['black', 'black', 'nothing'])
    assert.deepEqual(await controls(page), beforeJoining('photo'))
  })

  void test('clicking your own preview opens the photo chooser, and the chosen photo shows', async () => {
    const { page } = await openRoom('preview-click')
    const placeholder = selfColors(page, [
      [200, 150],
      [60, 10],
      [10, 10]
    ])
    await eventually(placeholder, ['black', 'black', 'nothing'])

    // The click, not the file input, is what asks for a file
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.click('#self-label')
    ])
    await chooser.setFiles(image('red', 1000, 500))

    // Same wide photo as above: 288 by 144, in the middle of the frame
    const wide = selfColors(page, [
      [200, 150],
      [57, 150],
      [343, 150],
      [55, 150],
      [345, 150],
      [200, 79],
      [200, 221],
      [200, 77],
      [200, 223]
    ])
    await eventually(wide, [
      ...['red', 'red', 'red', 'nothing', 'nothing'],
      ...['red', 'red', 'nothing', 'nothing']
    ])
    assert.equal((await controls(page)).removePhoto, true)
  })

  void test('a file that is not an image leaves the last picture', async () => {
    const room = await openRoom('not an image')
    const { page } = room
    const errors: Error[] = []
    page.on('pageerror', (error) => errors.push(error))
    // The photo is only repainted in a call, so that is where a broken
    // photo would show
    await join(room)
    const center = selfColors(page, [[200, 150]])
    await eventually(center, ['black'])

    await page.setInputFiles('#photo', {
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not an image')
    })
    // The photo is drawn again every second
    await sleep(1500)
    assert.deepEqual(await center(), ['black'])
    assert.deepEqual(errors, [])
  })

  void test('a photo that decodes clears the warning for one that did not', async () => {
    const { page } = await openRoom('photo-recovers')
    await page.setInputFiles('#photo', {
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not an image')
    })
    await eventually(
      async () => (await controls(page)).error,
      "Photo: Pinto can't show that photo: the file could not be decoded. The last photo shown stays on the call."
    )
    await page.setInputFiles('#photo', image('blue', 100, 50))
    await eventually(async () => (await controls(page)).error, null)
  })

  void test('a photo warning that was cleared shows again for the next bad photo', async () => {
    const { page } = await openRoom('photo-warns-twice')
    const bad = {
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not an image')
    }
    const warning =
      "Photo: Pinto can't show that photo: the file could not be decoded. The last photo shown stays on the call."
    await page.setInputFiles('#photo', bad)
    await eventually(async () => (await controls(page)).error, warning)
    await page.setInputFiles('#photo', image('blue', 100, 50))
    await eventually(async () => (await controls(page)).error, null)
    await page.setInputFiles('#photo', bad)
    await eventually(async () => (await controls(page)).error, warning)
  })

  void test('clearing the photo warning keeps a page error that is still showing', async () => {
    const { page } = await openRoom('photo-keeps-page-error')
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error('still broken')
      })
    })
    const shown = () =>
      page.evaluate(() => {
        const box = document.getElementById('error') as HTMLElement
        return box.hidden ? null : box.textContent
      })
    await eventually(
      async () => (await shown())?.includes('still broken') ?? false,
      true
    )
    await page.setInputFiles('#photo', {
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not an image')
    })
    await eventually(
      async () => (await shown())?.includes('Photo') ?? false,
      true
    )
    await page.setInputFiles('#photo', image('blue', 100, 50))
    await eventually(
      async () => (await shown())?.includes('Photo') ?? true,
      false
    )
    assert.match((await shown()) ?? '', /still broken/)
  })
})
