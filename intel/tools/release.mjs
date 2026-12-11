// The release model: verify a candidate without publishing, deploy a compatible Worker
// first, promote once under one lock, keep durable receipts, reconcile an interrupted promotion, and roll back by
// another recorded promotion. S1 is report-only: this runs against an in-memory site, Worker and receipt store built
// from invented fixtures. Nothing here talks to GitHub, Pages or Cloudflare.
import { digestOf } from '../lib/canonical.mjs'

export const SCHEMA_VERSION = 1

/** A fresh world: an empty site with no pointer, a Worker, an empty receipt store, a free lock. */
export function world({ worker } = {}) {
  return {
    site: { pointer: null, records: new Map(), artifacts: new Map() },
    worker: worker ?? { version: 'w0', supports: [0, 0], contentSha: null },
    receipts: [],
    lock: null,
    jobs: new Map(),
    verified: new Map(),
    log: [],
  }
}

/** The one explicit genesis. Never made by a missing pointer, an unavailable manifest or a cache miss. */
export function initGenesis(w, rec) {
  if (w.site.pointer !== null || w.site.records.size) throw new Error('genesis exists already')
  const record = sealRecord({ ...rec, artifactDigest: digestOf({ artifact: rec.artifact }), predecessor: null, genesis: true })
  w.site.records.set(record.release, record)
  w.site.artifacts.set(record.artifactDigest, rec.artifact)
  w.site.pointer = record.release
  w.receipts.push({ kind: 'genesis', release: record.release, state: 'done' })
  return record
}

/** A release record, immutable and addressed by the digest of its own content. */
export function sealRecord(rec) {
  const { artifact: _a, release: _r, ...body } = rec
  const content = { schemaVersion: SCHEMA_VERSION, ...body }
  return Object.freeze({ ...content, release: digestOf(content) })
}

/**
 * Verifies a candidate against the predecessor it expects. Publishes nothing. The result binds the source SHA, the
 * expected predecessor, the schema and meaning revisions, the content and guard digests, and the exact artifact.
 */
export function verifyCandidate(w, c) {
  const reasons = []
  const pred = c.predecessor ? w.site.records.get(c.predecessor) : null
  if (!c.predecessor) reasons.push('a candidate needs an accepted predecessor; genesis is initialised once, explicitly')
  else if (!pred) reasons.push(`its predecessor ${short(c.predecessor)} is not an accepted release`)
  if (pred) for (const r of identityReasons(pred.graph, c.graph, c.changes ?? {})) reasons.push(r)
  if (c.gate !== 'green') reasons.push('its gate is not green')
  const verification = {
    ok: reasons.length === 0,
    reasons,
    appSha: c.appSha,
    predecessor: c.predecessor,
    artifactDigest: digestOf({ artifact: c.artifact }),
    inputs: c.inputs,
    graph: c.graph,
    protocol: c.protocol,
    needsWorker: !!c.needsWorker,
    guardDigest: c.guardDigest,
    baselines: c.baselines,
  }
  // The exact artifact verified is kept by its digest; the promoter publishes these bytes and never rebuilds.
  if (verification.ok) w.verified.set(verification.artifactDigest, c.artifact)
  return { ...verification, id: digestOf(verification) }
}

/**
 * Identity rules across a release (3.2): a node gone from the graph needs an alias (a rename) or a removal record; a
 * node whose meaning changed under the same ID needs a meaning revision. Every reason is reported.
 */
export function identityReasons(before, after, changes) {
  const reasons = []
  const aliases = changes.aliases ?? {}
  const removals = changes.removals ?? {}
  for (const [id, node] of Object.entries(before)) {
    if (after[id]) {
      if (after[id].meaning !== node.meaning && after[id].meaningRevision <= node.meaningRevision) reasons.push(`${id}: its meaning changed with no meaning revision`)
      continue
    }
    if (aliases[id]) {
      if (!after[aliases[id]]) reasons.push(`${id}: its alias names ${aliases[id]}, which is not in the candidate`)
    } else if (!removals[id]) reasons.push(`${id}: gone with no alias and no removal record`)
    else if (node.protected && removals[id].tier !== 'T3') reasons.push(`${id}: a protected route removed without a T3 removal record`)
  }
  return reasons
}

/**
 * Deploys a Worker for a verified candidate, through the wrapped local command. It must keep serving the accepted
 * contract while it supports the new one. Returns its receipt, or throws and leaves the old Worker in place.
 */
export function deployWorker(w, verification, { version, supports, fail = false }) {
  if (!verification.ok) throw new Error('only a verified candidate is deployed')
  const pred = w.site.records.get(w.site.pointer)
  const old = pred?.protocol ?? 0
  if (!(supports[0] <= old && old <= supports[1])) throw new Error(`the new Worker would stop serving the accepted protocol ${old}`)
  if (!(supports[0] <= verification.protocol && verification.protocol <= supports[1])) throw new Error(`the new Worker does not support the candidate's protocol ${verification.protocol}`)
  if (fail) {
    w.log.push({ kind: 'worker-deploy-failed', version })
    throw new Error('the Worker deploy failed; the old Worker stays')
  }
  w.worker = { version, supports, contentSha: verification.appSha }
  const receipt = { kind: 'worker', verification: verification.id, version, supports, state: 'done' }
  w.receipts.push(receipt)
  return receipt
}

/**
 * Promotes a verified candidate, once, under the single lock shared by Pages, the Worker wrapper and rollbacks.
 * `interruptAfter` stops it after a named step, as a crash would, to exercise reconciliation.
 */
export function promote(w, verification, { holder = 'promoter', interruptAfter = null, rollbackOf = null } = {}) {
  if (w.lock && w.lock !== holder) return refuse(w, verification, `the promotion lock is held by ${w.lock}`)
  const open = w.receipts.find((r) => r.kind === 'promotion' && r.state === 'started')
  if (open) return refuse(w, verification, `promotion ${short(open.release)} was interrupted; reconcile it before anything else is released`)
  if (!verification.ok) return refuse(w, verification, 'it is not verified: ' + verification.reasons.join('; '))
  w.lock = holder
  try {
    if (w.site.pointer !== verification.predecessor && !rollbackOf) return refuse(w, verification, `superseded: the accepted release is ${short(w.site.pointer)}, not ${short(verification.predecessor)}; verify it again`)
    const workerOk = verification.needsWorker
      ? w.receipts.some((r) => r.kind === 'worker' && r.verification === verification.id && r.state === 'done') && supports(w.worker, verification.protocol)
      : supports(w.worker, verification.protocol)
    if (!workerOk) return refuse(w, verification, `no Worker receipt that serves protocol ${verification.protocol}: the Worker goes first`)
    const record = sealRecord({
      appSha: verification.appSha,
      predecessor: w.site.pointer,
      artifactDigest: verification.artifactDigest,
      inputs: verification.inputs,
      graph: verification.graph,
      protocol: verification.protocol,
      guardDigest: verification.guardDigest,
      baselines: verification.baselines,
      workerReceipt: { version: w.worker.version, supports: w.worker.supports },
      ...(rollbackOf ? { rollbackOf } : {}),
    })
    const receipt = { kind: 'promotion', release: record.release, verification: verification.id, from: w.site.pointer, state: 'started' }
    w.receipts.push(receipt)
    if (interruptAfter === 'receipt') return { ok: false, interrupted: true, record }
    // Never rebuilds: the bytes published are the verified artifact's, checked again by digest.
    const bytes = w.verified.get(verification.artifactDigest) ?? w.site.artifacts.get(verification.artifactDigest)
    if (bytes === undefined || digestOf({ artifact: bytes }) !== verification.artifactDigest) {
      receipt.state = 'abandoned'
      return refuse(w, verification, 'the verified artifact is missing or changed since verification; it is never rebuilt')
    }
    w.site.records.set(record.release, record)
    w.site.artifacts.set(record.artifactDigest, bytes)
    if (interruptAfter === 'publish') return { ok: false, interrupted: true, record }
    w.site.pointer = record.release
    receipt.state = 'done'
    return { ok: true, record }
  } finally {
    if (interruptAfter === null) w.lock = null
  }
}

/**
 * Reconciles an interrupted promotion before anything else: the site and the receipt must agree. If the record was
 * published, the pointer is moved to it and the receipt closed (its checks held when it started, and nothing else
 * could be released meanwhile); if not, the receipt is closed as abandoned and the pointer is left where it was.
 */
export function reconcile(w, holder = 'promoter') {
  if (w.lock && w.lock !== holder) w.lock = null // a crashed holder's lock is taken over by the promoter alone
  const open = w.receipts.find((r) => r.kind === 'promotion' && r.state === 'started')
  if (!open) return { reconciled: false }
  if (w.site.records.has(open.release)) {
    if (w.site.pointer !== open.release) {
      if (w.site.pointer !== open.from) throw new Error('the site moved during an interrupted promotion; stop and look')
      w.site.pointer = open.release
    }
    open.state = 'done'
  } else open.state = 'abandoned'
  w.lock = null
  return { reconciled: true, outcome: open.state, release: open.release }
}

/**
 * A rollback is another recorded promotion: only to an already verified app and content pair, only while the
 * Worker still supports it, after checking stored-data and queued-job compatibility, and keeping the current
 * enforcement policy and ratchet floor.
 */
export function rollback(w, targetRelease, { policy, ratchetFloor, storedSchema }) {
  const target = w.site.records.get(targetRelease)
  if (!target) return { ok: false, reason: 'only an already accepted release can be restored' }
  if (!supports(w.worker, target.protocol)) return { ok: false, reason: `the Worker no longer supports protocol ${target.protocol}` }
  if (target.storedSchema !== undefined && storedSchema > target.storedSchema) return { ok: false, reason: 'stored data is newer than the target can read' }
  for (const [id, job] of w.jobs) if (!supports(w.worker, job.release.protocol)) return { ok: false, reason: `pending job ${id} would lose its release` }
  const v = {
    ok: true,
    reasons: [],
    appSha: target.appSha,
    predecessor: w.site.pointer,
    artifactDigest: target.artifactDigest,
    inputs: target.inputs,
    graph: target.graph,
    protocol: target.protocol,
    needsWorker: false,
    // What a rollback keeps: today's enforcement, never the target's.
    guardDigest: policy,
    baselines: { ...target.baselines, ratchetFloor },
  }
  v.id = digestOf(v)
  return promote(w, v, { rollbackOf: targetRelease })
}

function supports(worker, protocol) {
  return worker.supports[0] <= protocol && protocol <= worker.supports[1]
}

function refuse(w, verification, reason) {
  w.receipts.push({ kind: 'refusal', verification: verification.id, reason, state: 'done' })
  return { ok: false, reason }
}

function short(d) {
  return d ? String(d).slice(7, 15) : 'none'
}
