// Canonical bytes and digests for everything the Intelligence Registry writes (
// sorted records, repository-relative `/` paths, UTF-8 with LF). One rule, used by every tool, so the same input
// gives the same bytes on Windows and Ubuntu.
import { createHash } from 'node:crypto'

/** JSON with object keys sorted at every depth, two-space indent, LF, and one final LF. */
export function canonical(value) {
  return JSON.stringify(sortKeys(value), null, 2) + '\n'
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = sortKeys(v[k])
    return out
  }
  return v
}

/** sha256 in hex of a string (UTF-8) or bytes. */
export function sha256(data) {
  return createHash('sha256').update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest('hex')
}

/** The digest of a value's canonical bytes, prefixed as every registry digest is. */
export function digestOf(value) {
  return 'sha256:' + sha256(canonical(value))
}

/** A path made repository-relative with `/` separators, whatever the platform gave. */
export function repoPath(root, abs) {
  const r = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const a = abs.replace(/\\/g, '/')
  if (!a.toLowerCase().startsWith(r.toLowerCase() + '/')) throw new Error(`path outside the repository: ${abs}`)
  return a.slice(r.length + 1)
}

/** Text with CRLF and lone CR made LF, so a checkout's line endings never change a digest. */
export function lf(text) {
  return text.replace(/\r\n?/g, '\n')
}

/** Stable sort by a string key, never by the platform's locale. */
export function byKey(key) {
  return (a, b) => {
    const x = key(a)
    const y = key(b)
    return x < y ? -1 : x > y ? 1 : 0
  }
}
