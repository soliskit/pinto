// @ts-check
// The error box: one entry per kind of problem, so concurrent problems stay visible.
import { errorBox } from './room-elements.js'

// One entry per kind of problem, so concurrent problems all stay visible
/** @type {Map<string, { heading: HTMLHeadingElement, message: HTMLHeadingElement }>} */
const errorEntries = new Map()

/**
 * @param {string} heading
 * @param {string} message
 * @param {string} key
 */
export function showError(heading, message, key = heading) {
  let entry = errorEntries.get(key)
  if (!entry) {
    const box = document.createElement('div')
    const headingElement = document.createElement('h1')
    const messageElement = document.createElement('h2')
    box.append(headingElement, messageElement)
    errorBox.append(box)
    entry = { heading: headingElement, message: messageElement }
    errorEntries.set(key, entry)
  }
  entry.heading.textContent = heading
  entry.message.textContent = message
  errorBox.hidden = false
}

/** Clears only the warning whose cause has recovered. */
export function clearError(/** @type {string} */ key) {
  const entry = errorEntries.get(key)
  // Nothing shown under this key: leave the box as it is, since an error
  // from elsewhere may be showing in it
  if (!entry) return
  entry.heading.parentElement?.remove()
  errorEntries.delete(key)
  // The box also holds a page error that page-error.js added, so it hides
  // only when nothing at all is left in it
  errorBox.hidden = errorBox.childElementCount === 0
}
