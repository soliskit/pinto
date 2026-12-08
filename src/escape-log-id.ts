// One caller-controlled string in, one log-safe string out. The line
// breaks, C0 and C1 controls, delete, and the bidi controls enumerated
// below become fixed visible ASCII forms; every other code point passes
// through unchanged. The backslash escapes first so the mapping is
// reversible: an escaped real line break never collides with a typed
// backslash-n.
// The pass is a single replace over the unsafe code points.
const LOG_UNSAFE =
  // eslint-disable-next-line no-control-regex -- matching control code points is the point
  /[\x00-\x1f\\\x7f\x80-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu

export function escapeLogId(id: string): string {
  return id.replace(LOG_UNSAFE, (ch) => {
    const cp = ch.codePointAt(0) as number
    if (cp === 0x5c) return '\\\\'
    if (cp === 0x0a) return '\\n'
    if (cp === 0x0d) return '\\r'
    return `\\u${cp.toString(16).padStart(4, '0')}`
  })
}
