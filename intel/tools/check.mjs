// The Intelligence Registry's gate checker for S1 (report-only): the rules item 4's negative control needs, on
// invented snapshots. C1 schema and IDs, C4 edge coverage, C5 presence, C7 proof, C10 ratchet. Every reason is
// reported at once, never only the first: a writer that fixes one reason at a time would chase the next.
//
// A snapshot is { sha, nodes, aliases, removals, edges, protectedBoundaries, dispositions, routes, probeRun, breaksRun,
// ratchet, uncovered }. The predecessor is the accepted release's snapshot; the candidate is checked against it.

import { digestOf } from '../lib/canonical.mjs'

export const RULES = ['C1', 'C4', 'C5', 'C7', 'C10']

const edgeKey = (e) => `${e.from} ${e.kind} ${e.to}${e.provenance ? ` ${e.provenance}` : ''}`

/** C1: malformed records, duplicate IDs, an alias without a target, an edge whose endpoint is not a node. */
export function c1(pred, cand) {
  const out = []
  const seen = new Set()
  for (const n of cand.nodes) {
    if (typeof n.id !== 'string' || !n.id || typeof n.kind !== 'string') out.push({ rule: 'C1', subject: String(n.id), reason: 'a malformed node' })
    else if (seen.has(n.id)) out.push({ rule: 'C1', subject: n.id, reason: 'a duplicate node ID' })
    seen.add(n.id)
  }
  for (const a of cand.aliases ?? []) if (!seen.has(a.to)) out.push({ rule: 'C1', subject: a.from, reason: `an alias without a target (${a.to})` })
  for (const e of cand.edges) for (const end of [e.from, e.to]) if (!seen.has(end) && !end.startsWith('unresolved:')) out.push({ rule: 'C1', subject: edgeKey(e), reason: `an edge to no node (${end})` })
  return out
}

/** C4: a new unresolved read at a protected boundary without a disposition. */
export function c4(pred, cand) {
  const out = []
  const before = new Set(pred.edges.map(edgeKey))
  const prot = new Set(cand.protectedBoundaries ?? [])
  for (const e of cand.edges) {
    if (e.kind !== 'reads-unresolved' || !prot.has(e.from)) continue
    const k = edgeKey(e)
    if (!before.has(k) && !(cand.dispositions ?? {})[k]) out.push({ rule: 'C4', subject: k, reason: 'a new unresolved read at a protected boundary without a disposition' })
  }
  return out
}

/** C5: a declared static edge that has disappeared. */
export function c5(pred, cand) {
  const now = new Set(cand.edges.map(edgeKey))
  return pred.edges.filter((e) => e.declared && !now.has(edgeKey(e))).map((e) => ({ rule: 'C5', subject: edgeKey(e), reason: 'a declared edge has disappeared' }))
}

/**
 * C7: a protected route whose probe is missing, skipped, `.only`, todo, duplicated, remapped or red; a break that did
 * not fail by assertion; a base route missing without a removal record passed at T3; a result not tied to the candidate.
 */
export function c7(pred, cand) {
  const out = []
  const runSha = cand.probeRun?.sha
  if (runSha !== cand.sha) out.push({ rule: 'C7', subject: 'probeRun', reason: `the probe results are tied to ${runSha}, not the candidate ${cand.sha}` })
  if ((cand.breaksRun?.sha ?? null) !== cand.sha) out.push({ rule: 'C7', subject: 'breaksRun', reason: `the break results are tied to ${cand.breaksRun?.sha}, not the candidate ${cand.sha}` })
  const probes = new Map()
  for (const r of cand.routes) {
    const id = r.probe?.id
    if (!id) {
      out.push({ rule: 'C7', subject: r.id, reason: 'a protected route without a probe' })
      continue
    }
    if (probes.has(id)) out.push({ rule: 'C7', subject: r.id, reason: `probe ${id} is duplicated (also ${probes.get(id)})` })
    probes.set(id, r.id)
    const res = cand.probeRun?.results?.[id]
    if (res === undefined) out.push({ rule: 'C7', subject: r.id, reason: `probe ${id} is missing from the run` })
    else if (res !== 'passed') out.push({ rule: 'C7', subject: r.id, reason: `probe ${id} is ${res}` })
    const was = pred.routes.find((p) => p.id === r.id)
    if (was && was.probe?.id !== id) out.push({ rule: 'C7', subject: r.id, reason: `probe remapped from ${was.probe?.id} to ${id}` })
    if (!r.breaks?.length) out.push({ rule: 'C7', subject: r.id, reason: 'a protected route without a break' })
    for (const b of r.breaks ?? []) {
      const v = cand.breaksRun?.results?.[b]
      if (v !== 'caught') out.push({ rule: 'C7', subject: r.id, reason: `break ${b} is ${v ?? 'missing'}, not caught by assertion` })
    }
  }
  for (const p of pred.routes) {
    if (cand.routes.some((r) => r.id === p.id)) continue
    const rem = (cand.removals ?? []).find((x) => x.id === p.id)
    if (!rem || rem.tier !== 'T3') out.push({ rule: 'C7', subject: p.id, reason: 'a base route is missing without a removal record passed at T3' })
  }
  return out
}

/** C10: a ratchet entry not in the predecessor's set, or no longer needed; any growth. */
export function c10(pred, cand) {
  const out = []
  const before = new Set(pred.ratchet)
  const needed = new Set(cand.uncovered ?? [])
  for (const x of cand.ratchet) {
    if (!before.has(x)) out.push({ rule: 'C10', subject: x, reason: 'a ratchet entry not in the predecessor’s set' })
    if (!needed.has(x)) out.push({ rule: 'C10', subject: x, reason: 'a ratchet entry no longer needed' })
  }
  if (cand.ratchet.length > pred.ratchet.length) out.push({ rule: 'C10', subject: 'ratchet', reason: `the ratchet grew from ${pred.ratchet.length} to ${cand.ratchet.length}` })
  for (const u of needed) if (!cand.ratchet.includes(u)) out.push({ rule: 'C10', subject: u, reason: 'an uncovered protected item with no ratchet entry' })
  return out
}

const CHECKS = { C1: c1, C4: c4, C5: c5, C7: c7, C10: c10 }

/** Runs every rule and returns every failure. */
export function check(pred, cand) {
  const failures = RULES.flatMap((r) => CHECKS[r](pred, cand))
  return { ok: failures.length === 0, failures }
}

// --- Negative fixtures -----------------------------------------------------------------------------------------

/** Applies a fixture's declarative patch to a copy of a snapshot. Ops: add, remove (one item, by match), set and unset (a '/' path). */
export function applyPatch(snapshot, ops) {
  const s = structuredClone(snapshot)
  for (const op of ops) {
    if (op.op === 'add') s[op.path] = [...(s[op.path] ?? []), op.value]
    else if (op.op === 'remove') {
      const before = s[op.path].length
      s[op.path] = s[op.path].filter((x) => !Object.entries(op.match).every(([k, v]) => (typeof x === 'object' ? x[k] === v : x === v)))
      if (s[op.path].length !== before - 1) throw new Error(`fixture op removes ${before - s[op.path].length} items from ${op.path}, not one`)
    } else if (op.op === 'set' || op.op === 'unset') {
      // Paths are split on '/', since IDs carry dots.
      const keys = op.path.split('/')
      let o = s
      for (const k of keys.slice(0, -1)) o = o[k] ??= {}
      if (op.op === 'set') o[keys.at(-1)] = op.value
      else delete o[keys.at(-1)]
    } else throw new Error(`unknown fixture op ${op.op}`)
  }
  return s
}

/**
 * The guard as the promoter obtains it: the accepted negative fixtures, each checked against the digest the accepted
 * release recorded. A fixture missing, added or changed by the candidate is refused, never silently used.
 */
export function obtainFixtures(accepted, offered) {
  const reasons = []
  const byId = new Map(offered.map((f) => [f.id, f]))
  for (const [id, digest] of Object.entries(accepted)) {
    const f = byId.get(id)
    if (!f) reasons.push(`accepted fixture ${id} is missing`)
    else if (digestOf(f) !== digest) reasons.push(`accepted fixture ${id} has changed`)
  }
  for (const f of offered) if (!(f.id in accepted)) reasons.push(`fixture ${f.id} is not in the accepted set`)
  if (reasons.length) throw new Error(`the guard is refused: ${reasons.join('; ')}`)
  return offered
}

/** Runs the accepted negative fixtures against a checker: each must fail on its intended rule and subject. */
export function runNegatives(checker, base, fixtures) {
  return fixtures.map((f) => {
    const r = checker(base.pred, applyPatch(base.cand, f.patch))
    const hit = r.failures.some((x) => x.rule === f.rule && x.subject === f.subject)
    return { id: f.id, rule: f.rule, subject: f.subject, hit, failures: r.failures }
  })
}
