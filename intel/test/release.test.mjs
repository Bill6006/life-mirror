// S1 items 5 and 6: the release scenarios and pinning, simulated with invented fixtures. Nothing is deployed.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { world, initGenesis, verifyCandidate, deployWorker, promote, reconcile, rollback } from '../tools/release.mjs'
import { rawUrl, legacyRepoFileUrl, LEGACY_SUFFIX_LINE, resolveRelease, readInput, startJob, jobRead } from '../tools/pin.mjs'
import { sha256 } from '../lib/canonical.mjs'

const SHA = (n) => String(n).repeat(40).slice(0, 40)
const G1 = { 'field.a': { meaning: 'invented a', meaningRevision: 1 }, 'route.forecast-width': { meaning: 'bounds to width to line', meaningRevision: 1, protected: true } }
const POLICY = 'sha256:' + 'a'.repeat(64)
const BASE = { predecessorBaseline: 'p', lastQualified: 'q' }
const files = new Map() // invented public files, by full URL
function publish(sha, path, text) {
  files.set(rawUrl('Bill6006/life-mirror', sha, path), text)
  return { name: path.split('/').pop(), path, sha, digest: 'sha256:' + sha256(text) }
}
const fetchText = async (url) => {
  if (!files.has(url)) throw new Error(`404 ${url}`)
  return files.get(url)
}

function genesisWorld() {
  const w = world({ worker: { version: 'w1', supports: [1, 1], contentSha: SHA(1) } })
  const lib1 = publish(SHA(1), 'src/library.json', '{"cards":["invented one"]}')
  initGenesis(w, { appSha: SHA(1), artifact: 'app-bytes-1', inputs: [lib1], graph: G1, protocol: 1, guardDigest: POLICY, baselines: BASE })
  return w
}
const candidate = (w, n, extra = {}) => ({ appSha: SHA(n), predecessor: w.site.pointer, artifact: `app-bytes-${n}`, inputs: [publish(SHA(n), 'src/library.json', `{"cards":["invented ${n}"]}`)], graph: G1, protocol: 1, gate: 'green', guardDigest: POLICY, baselines: BASE, ...extra })

// A refusal's message, or a sentence that fails the match when the promise resolves: an assertion either way, never a
// matcher's own error (a break counts only when its probe fails by assertion).
const refusal = (p) => p.then(() => 'resolved without refusing', (e) => String(e?.message))

describe('S1 item 5: release scenarios', () => {
  it('genesis is made once, explicitly; a missing pointer never makes one', () => {
    const w = world()
    const v = verifyCandidate(w, { appSha: SHA(2), predecessor: null, artifact: 'x', inputs: [], graph: G1, protocol: 0, gate: 'green' })
    expect(v.ok).toBe(false)
    expect(v.reasons.join()).toMatch(/genesis is initialised once, explicitly/)
    expect(promote(w, v).ok).toBe(false)
    expect(w.site.pointer).toBe(null)
    const g = genesisWorld()
    expect(() => initGenesis(g, { appSha: SHA(3), artifact: 'y', inputs: [], graph: G1, protocol: 1 })).toThrow(/genesis exists already/)
  })

  it('Worker-first bootstrap: a change to Brain inputs is refused until a compatible Worker is deployed, then promoted', () => {
    const w = genesisWorld()
    const v = verifyCandidate(w, candidate(w, 2, { protocol: 2, needsWorker: true }))
    expect(v.ok).toBe(true)
    // Before any Worker: refused, and nothing published.
    const early = promote(w, v)
    expect(early).toMatchObject({ ok: false })
    expect(early).toMatchObject({ ok: false, reason: expect.stringMatching(/the Worker goes first/) })
    const before = w.site.pointer
    // A Worker that would stop serving the accepted protocol 1 is refused by the wrapper.
    expect(() => deployWorker(w, v, { version: 'w2-bad', supports: [2, 2] })).toThrow(/stop serving the accepted protocol 1/)
    // The transitional Worker serves both, reading the pinned, accepted content until readers switch.
    expect(w.worker).toMatchObject({ version: 'w1', contentSha: SHA(1) })
    deployWorker(w, v, { version: 'w2', supports: [1, 2] })
    expect(w.site.pointer).toBe(before)
    const p = promote(w, v)
    expect(p.ok).toBe(true)
    expect(p.record.workerReceipt).toEqual({ version: 'w2', supports: [1, 2] })
    expect(w.site.pointer).toBe(p.record.release)
  })

  it('mixed and stale content: a task keeps its one release, a mixed input is refused, and offline use is labelled stale', async () => {
    const w = genesisWorld()
    const records = (id) => w.site.records.get(id)
    const fetchJson = async (u) => (u === 'pointer' ? { release: w.site.pointer } : records(u))
    const t1 = await resolveRelease(fetchJson, { pointerUrl: 'pointer', recordUrl: (id) => id })
    const v = verifyCandidate(w, candidate(w, 2))
    expect(promote(w, v).ok).toBe(true)
    // The pointer moved mid-task; the task still reads its own release's input, by its own SHA and digest.
    expect(await readInput(t1.release, 'library.json', fetchText)).toBe('{"cards":["invented one"]}')
    // A mixed read: the old release's input entry pointed at the new commit's bytes.
    const mixed = { ...t1.release, inputs: [{ ...t1.release.inputs[0], sha: SHA(2) }] }
    expect(await refusal(readInput(mixed, 'library.json', fetchText))).toMatch(/mixed or stale content is refused/)
    // A record whose content does not match its name is refused.
    const forged = async (u) => (u === 'pointer' ? { release: w.site.pointer } : { ...records(u), appSha: SHA(9) })
    expect(await refusal(resolveRelease(forged, { pointerUrl: 'pointer', recordUrl: (id) => id }))).toMatch(/does not match its name/)
    // Offline: the cached pointer is used and the task is stale; with no cache, the bundled graph is used.
    const off = await resolveRelease(fetchJson, { pointerUrl: 'pointer', recordUrl: (id) => id, cached: { release: t1.release.release }, online: false })
    expect(off.stale).toBe(true)
    expect(await refusal(resolveRelease(fetchJson, { pointerUrl: 'pointer', recordUrl: (id) => id, online: false }))).toMatch(/bundled graph is used, and labelled/)
  })

  it('competing promotions: one wins under the lock; the other is superseded and must be verified again', () => {
    const w = genesisWorld()
    const a = verifyCandidate(w, candidate(w, 2))
    const b = verifyCandidate(w, candidate(w, 3))
    // B arrives while A holds the lock.
    w.lock = 'promoter-a'
    expect(promote(w, b, { holder: 'promoter-b' })).toMatchObject({ ok: false, reason: expect.stringMatching(/lock is held by promoter-a/) })
    w.lock = null
    expect(promote(w, a).ok).toBe(true)
    const late = promote(w, b)
    expect(late.ok).toBe(false)
    expect(late).toMatchObject({ ok: false, reason: expect.stringMatching(/superseded/) })
    const again = verifyCandidate(w, candidate(w, 3))
    expect(promote(w, again).ok).toBe(true)
    expect(w.receipts.filter((r) => r.kind === 'refusal')).toHaveLength(2)
  })

  it('a failed Worker deploy leaves the old Worker and blocks promotion; its retry succeeds', () => {
    const w = genesisWorld()
    const v = verifyCandidate(w, candidate(w, 2, { protocol: 2, needsWorker: true }))
    expect(() => deployWorker(w, v, { version: 'w2', supports: [1, 2], fail: true })).toThrow(/deploy failed/)
    expect(w.worker.version).toBe('w1')
    expect(promote(w, v)).toMatchObject({ ok: false, reason: expect.stringMatching(/Worker goes first/) })
    deployWorker(w, v, { version: 'w2', supports: [1, 2] })
    expect(promote(w, v).ok).toBe(true)
  })

  it('a promotion interrupted after publishing is reconciled before anything else is released', () => {
    const w = genesisWorld()
    const v = verifyCandidate(w, candidate(w, 2))
    const cut = promote(w, v, { interruptAfter: 'publish' })
    expect(cut.interrupted).toBe(true)
    expect(w.site.pointer).not.toBe(cut.record.release) // published, pointer not moved
    const next = verifyCandidate(w, candidate(w, 3))
    expect(promote(w, next, { holder: 'promoter' })).toMatchObject({ ok: false, reason: expect.stringMatching(/interrupted; reconcile it before anything else/) })
    expect(reconcile(w)).toMatchObject({ reconciled: true, outcome: 'done' })
    expect(w.site.pointer).toBe(cut.record.release)
    // An interruption before publishing is closed as abandoned, the site unchanged.
    const v3 = verifyCandidate(w, candidate(w, 3))
    const before = w.site.pointer
    promote(w, v3, { interruptAfter: 'receipt' })
    expect(reconcile(w)).toMatchObject({ outcome: 'abandoned' })
    expect(w.site.pointer).toBe(before)
  })

  it('the promoter never rebuilds: an artifact changed after verification is refused', () => {
    const w = genesisWorld()
    const v = verifyCandidate(w, candidate(w, 2))
    w.verified.set(v.artifactDigest, 'app-bytes-2, rebuilt')
    expect(promote(w, v)).toMatchObject({ ok: false, reason: expect.stringMatching(/never rebuilt/) })
  })

  it('rollback with an old client and a pending task: a recorded promotion that keeps today\'s policy and the job\'s release', async () => {
    const w = genesisWorld()
    const r1 = w.site.pointer
    const v2 = verifyCandidate(w, candidate(w, 2, { protocol: 2, needsWorker: true }))
    deployWorker(w, v2, { version: 'w2', supports: [1, 2] })
    const r2 = promote(w, v2).record.release
    // A pending Path task started on R2, and an old client still on R1's bundle.
    const job = startJob(w.site.records.get(r2))
    w.jobs.set('path-task-1', job)
    const first = await jobRead(job, 'library.json', fetchText)
    const NEW_POLICY = 'sha256:' + 'b'.repeat(64)
    const back = rollback(w, r1, { policy: NEW_POLICY, ratchetFloor: 41, storedSchema: 0 })
    expect(back.ok).toBe(true)
    expect(back.record.rollbackOf).toBe(r1)
    expect(back.record.predecessor).toBe(r2)
    expect(back.record.guardDigest).toBe(NEW_POLICY)
    expect(back.record.baselines.ratchetFloor).toBe(41)
    // The pending task still reads R2's bytes; the old client's protocol 1 is still served.
    expect(await jobRead(job, 'library.json', fetchText)).toBe(first)
    expect(job.release.release).toBe(r2)
    expect(w.worker.supports[0]).toBeLessThanOrEqual(1)
    // A Worker that dropped protocol 1 would make the same rollback refuse.
    w.worker = { ...w.worker, supports: [2, 2] }
    expect(rollback(w, r1, { policy: NEW_POLICY, ratchetFloor: 41, storedSchema: 0 })).toMatchObject({ ok: false, reason: expect.stringMatching(/no longer supports protocol 1/) })
  })

  it('a rename, a removal and a meaning revision under the same ID: each needs its record', () => {
    const w = genesisWorld()
    const g2 = { 'field.renamed': G1['field.a'], 'route.forecast-width': { ...G1['route.forecast-width'], meaning: 'bounds to width to a new line' } }
    const bare = verifyCandidate(w, candidate(w, 2, { graph: g2 }))
    expect(bare.ok).toBe(false)
    expect(bare.reasons).toEqual(['field.a: gone with no alias and no removal record', 'route.forecast-width: its meaning changed with no meaning revision'])
    const g3 = { 'field.renamed': G1['field.a'], 'route.forecast-width': { ...g2['route.forecast-width'], meaningRevision: 2 } }
    expect(verifyCandidate(w, candidate(w, 2, { graph: g3, changes: { aliases: { 'field.a': 'field.renamed' } } })).ok).toBe(true)
    const g4 = { 'field.a': G1['field.a'] }
    expect(verifyCandidate(w, candidate(w, 2, { graph: g4, changes: { removals: { 'route.forecast-width': { tier: 'T2' } } } })).reasons).toEqual(['route.forecast-width: a protected route removed without a T3 removal record'])
    expect(verifyCandidate(w, candidate(w, 2, { graph: g4, changes: { removals: { 'route.forecast-width': { tier: 'T3', reason: 'invented' } } } })).ok).toBe(true)
  })
})

describe('S1 item 6: pinning', () => {
  it('the copy of the suffix derivation matches the Worker\'s own line', () => {
    expect(readFileSync('worker/src/paths.ts', 'utf8')).toContain(LEGACY_SUFFIX_LINE)
  })

  it('a digest-named input resolves by its explicit path; the suffix derivation returns the library for both documents', async () => {
    const digestNamed = 'https://bill6006.github.io/life-mirror/intel/inputs/library.3f9a0c.json'
    expect(legacyRepoFileUrl(digestNamed, 'generator/PROCEDURE.md')).toBe(digestNamed)
    expect(legacyRepoFileUrl(digestNamed, 'generator/DOSSIER.md')).toBe(digestNamed)
    const proc = publish(SHA(4), 'generator/PROCEDURE.md', 'invented procedure')
    const doss = publish(SHA(4), 'generator/DOSSIER.md', 'invented dossier')
    const release = { inputs: [proc, doss] }
    expect(await readInput(release, 'PROCEDURE.md', fetchText)).toBe('invented procedure')
    expect(await readInput(release, 'DOSSIER.md', fetchText)).toBe('invented dossier')
    expect(() => rawUrl('Bill6006/life-mirror', 'main', 'src/library.json')).toThrow(/not a full Git SHA/)
  })

  it('a multi-request task keeps its release and its bytes while the pointer moves', async () => {
    const w = genesisWorld()
    const job = startJob(w.site.records.get(w.site.pointer))
    const a = await jobRead(job, 'library.json', fetchText)
    promote(w, verifyCandidate(w, candidate(w, 5)))
    // Even if the old commit's file became unreadable, the job keeps the bytes it read.
    files.delete(rawUrl('Bill6006/life-mirror', SHA(1), 'src/library.json'))
    expect(await jobRead(job, 'library.json', fetchText)).toBe(a)
    expect(job.release.appSha).toBe(SHA(1))
  })
})
