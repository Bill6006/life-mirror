// The hypothesis ledger, as a library and a check. S1 runs it on invented
// fixtures only, and never reads a real ledger.
//
//   origins/<id>.json  one immutable file per idea
//   events.jsonl       append-only; every line chained to the one before by its hash
//   a retained head    {seq, hash}, kept apart from the ledger (the publisher's receipt, Git history)
//
// An idea's standing comes from its own events alone. A join with a release (its subjects resolving, a route being
// shown) is reported beside it and never upgrades it.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { canonical, sha256, lf } from '../lib/canonical.mjs'

export const EVENT_KINDS = ['origin', 'result', 'contradiction', 'rival', 'supersession', 'disposition', 'correction', 'retired-subject']
const GENESIS = '0'.repeat(64)

/** The hash of one event, chained to the hash before it. The event's own `hash` field is left out of what is hashed. */
export function eventHash(prev, event) {
  const { hash: _ignored, ...body } = event
  return sha256(prev + '\n' + canonical(body))
}

/** Appends an event to an in-memory chain, filling seq, prev and hash. Returns the new event. */
export function append(events, event) {
  if (!EVENT_KINDS.includes(event.kind)) throw new Error(`unknown event kind: ${event.kind}`)
  const prev = events.length ? events[events.length - 1].hash : GENESIS
  const e = { ...event, seq: events.length + 1, prev }
  e.hash = eventHash(prev, e)
  events.push(e)
  return e
}

/** Reads a ledger folder: its origins by id, and its events in file order. */
export function readLedger(dir) {
  const origins = new Map()
  const od = join(dir, 'origins')
  if (existsSync(od)) {
    for (const f of readdirSync(od).filter((x) => x.endsWith('.json')).sort()) {
      const text = lf(readFileSync(join(od, f), 'utf8'))
      const o = JSON.parse(text)
      origins.set(o.id, { origin: o, digest: 'sha256:' + sha256(text), file: f })
    }
  }
  const ef = join(dir, 'events.jsonl')
  const events = existsSync(ef) ? lf(readFileSync(ef, 'utf8')).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []
  return { origins, events }
}

/**
 * Checks a ledger against a head retained apart from it. Every reason is reported, never only the first.
 * - the chain must hold link by link (a changed, removed or reordered line breaks it);
 * - the retained head must sit on the chain at its own seq with its own hash (a history rewritten and re-chained
 *   from scratch passes the first test and fails this one);
 * - every origin file must still have the digest its origin event recorded (origins are immutable).
 */
export function verifyLedger({ origins, events }, retainedHead) {
  const reasons = []
  let prev = GENESIS
  events.forEach((e, i) => {
    if (e.seq !== i + 1) reasons.push(`event ${i + 1}: seq is ${e.seq}`)
    if (e.prev !== prev) reasons.push(`event ${i + 1}: prev does not match the hash before it`)
    if (eventHash(e.prev, e) !== e.hash) reasons.push(`event ${i + 1}: hash does not match its content`)
    prev = e.hash
  })
  if (!retainedHead) reasons.push('no retained head was given: the chain alone cannot show a rewrite')
  else {
    const at = events[retainedHead.seq - 1]
    if (!at) reasons.push(`the retained head is at seq ${retainedHead.seq}, past the ledger's ${events.length} events: history was cut`)
    else if (at.hash !== retainedHead.hash) reasons.push(`the event at the retained head's seq ${retainedHead.seq} has another hash: history was rewritten`)
  }
  for (const e of events.filter((x) => x.kind === 'origin')) {
    const o = origins.get(e.ideaId)
    if (!o) reasons.push(`idea ${e.ideaId}: its origin file is missing`)
    else if (o.digest !== e.originDigest) reasons.push(`idea ${e.ideaId}: its origin file changed after it was recorded`)
  }
  for (const id of origins.keys()) if (!events.some((e) => e.kind === 'origin' && e.ideaId === id)) reasons.push(`idea ${id}: an origin file with no origin event`)
  return { ok: reasons.length === 0, reasons, head: events.length ? { seq: events.length, hash: events[events.length - 1].hash } : { seq: 0, hash: GENESIS } }
}

/**
 * An idea's standing, from its own events only, and its join with a release beside it.
 * `release` is { ids: Set of live stable IDs, aliases: Map old→new, removed: Set, shown: Set of IDs with "Shown to change it" }.
 */
export function standing(ledger, ideaId, release) {
  const o = ledger.origins.get(ideaId)
  if (!o) throw new Error(`no idea ${ideaId}`)
  const own = ledger.events.filter((e) => e.ideaId === ideaId)
  // The ledger's own word. Only a disposition closes an idea, and only one that names evidence; absence never does.
  let status = 'untested'
  for (const e of own) {
    if (e.kind === 'result') status = e.verdict === 'supported' ? 'supported, with evidence' : e.verdict === 'not supported' ? 'not supported at this fixture' : status
    if (e.kind === 'contradiction') status = 'contested'
    if (e.kind === 'supersession') status = 'superseded'
    if (e.kind === 'disposition' && e.evidence && e.evidence.release) status = `closed: ${e.disposition}`
  }
  const subjects = o.origin.subjects.map((s) => {
    const id = release.aliases.get(s.id) ?? s.id
    return { id: s.id, now: id, live: release.ids.has(id), removed: release.removed.has(s.id) }
  })
  const orphaned = subjects.some((s) => !s.live)
  const retired = own.some((e) => e.kind === 'retired-subject')
  // A subject gone from the release leaves the idea pending and kept: never closed for absence.
  if ((orphaned || retired) && !status.startsWith('closed')) status = 'pending'
  const join = { linked: subjects.every((s) => s.live), routesShown: subjects.filter((s) => release.shown.has(s.now)).map((s) => s.now) }
  return { id: ideaId, status, subjects, join }
}

/** The original and every correction of an idea, oldest first: both always retrievable. */
export function history(ledger, ideaId) {
  const o = ledger.origins.get(ideaId)
  if (!o) throw new Error(`no idea ${ideaId}`)
  const corrections = ledger.events.filter((e) => e.ideaId === ideaId && e.kind === 'correction').map((e) => ({ seq: e.seq, field: e.field, from: e.from, to: e.to, why: e.why }))
  return { original: o.origin, originDigest: o.digest, corrections }
}

// CLI: node intel/tools/ledger.mjs verify <dir> <seq> <hash>
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('intel/tools/ledger.mjs') && process.argv[2] === 'verify') {
  const [dir, seq, hash] = process.argv.slice(3)
  const r = verifyLedger(readLedger(dir), seq ? { seq: Number(seq), hash } : null)
  console.log(JSON.stringify(r, null, 2))
  process.exit(r.ok ? 0 : 1)
}
