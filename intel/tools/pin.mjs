// Pinning: the site's manifest is a pointer; each logical task resolves one release and
// checks every input's digest before use; public files are read at the full Git SHA the release names, by an explicit
// path, never derived from another URL; a multi-request task keeps its release, and that release's bytes, for its life.
import { sha256, digestOf } from '../lib/canonical.mjs'

/** The URL of a public file at an immutable commit. */
export function rawUrl(repo, sha, path) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`not a full Git SHA: ${sha}`)
  if (path.startsWith('/') || path.includes('..') || path.includes('\\')) throw new Error(`not a repository path: ${path}`)
  return `https://raw.githubusercontent.com/${repo}/${sha}/${path}`
}

/**
 * Today's derivation in worker/src/paths.ts (`repoFile`): another file's URL made by replacing the library URL's
 * suffix. Copied here, text for text, so the pinning fixture can show where it goes wrong; a test checks the copy
 * against the Worker's own line, so a change there is seen.
 */
export const LEGACY_SUFFIX_LINE = "const url = env.LIBRARY_URL.replace(/src\\/library\\.json$/, path)"
export function legacyRepoFileUrl(libraryUrl, path) {
  return libraryUrl.replace(/src\/library\.json$/, path)
}

/**
 * Resolves the release a task will use: the pointer, then the record it names, whose digest must match its name.
 * `fetchJson(url)` stands for the network. Offline, a cached pointer may be used, and the task says so.
 */
export async function resolveRelease(fetchJson, { pointerUrl, recordUrl, cached = null, online = true }) {
  let pointer
  if (online) pointer = (await fetchJson(pointerUrl)).release
  else if (cached) pointer = cached.release
  else throw new Error('offline with no cached pointer: the bundled graph is used, and labelled')
  const record = await fetchJson(recordUrl(pointer))
  const { release, ...content } = record
  if (release !== pointer || digestOf(content) !== pointer) throw new Error(`the release record does not match its name ${pointer.slice(0, 15)}`)
  return { release: record, stale: !online }
}

/** Reads one named input of a release by its explicit path at the release's SHA, checking its digest. */
export async function readInput(release, name, fetchText, repo = 'Bill6006/life-mirror') {
  const input = release.inputs.find((i) => i.name === name)
  if (!input) throw new Error(`release has no input named ${name}`)
  const text = await fetchText(rawUrl(repo, input.sha, input.path))
  const got = 'sha256:' + sha256(text)
  if (got !== input.digest) throw new Error(`input ${name} at ${input.path}: digest ${got.slice(0, 15)} is not the release's ${input.digest.slice(0, 15)}; mixed or stale content is refused`)
  return text
}

/**
 * A multi-request task (Path generation, worker/src/paths.ts:290): it resolves one release at its start and keeps it,
 * and keeps the bytes it read, until it ends, whatever the pointer does meanwhile.
 */
export function startJob(release) {
  return { release, bytes: new Map() }
}
export async function jobRead(job, name, fetchText, repo) {
  if (!job.bytes.has(name)) job.bytes.set(name, await readInput(job.release, name, fetchText, repo))
  return job.bytes.get(name)
}
