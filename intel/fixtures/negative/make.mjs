// Writes the invented base snapshots and the accepted negative fixtures for S1 item 4, with the digests an accepted
// release would record (ACCEPTED.json). Run by hand when a fixture is deliberately changed: a change to this set is a
// guard change (T3). Nothing here is a real record.
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical, digestOf } from '../../lib/canonical.mjs'

const DIR = dirname(fileURLToPath(import.meta.url))
const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const BOUNDARY = 'boundary:worker/src/store.ts#Row.body'
const LOOKUP = 'fn:worker/src/lookup.ts#lookup'

const snapshot = (sha) => ({
  sha,
  nodes: [
    { id: 'table:widgets', kind: 'table' },
    { id: 'field:widgets.size', kind: 'field' },
    { id: 'field:widgets.note', kind: 'field' },
    { id: 'fn:src/widgets.ts#read', kind: 'callable' },
    { id: BOUNDARY, kind: 'boundary' },
    { id: LOOKUP, kind: 'callable' },
  ],
  aliases: [],
  removals: [],
  edges: [
    { from: 'field:widgets.size', kind: 'reads', to: 'fn:src/widgets.ts#read', declared: true },
    { from: BOUNDARY, kind: 'reads', to: LOOKUP, provenance: 'adapter:adapter.store', declared: true },
    { from: BOUNDARY, kind: 'reads-unresolved', to: LOOKUP, provenance: 'unresolved:note' },
  ],
  protectedBoundaries: [BOUNDARY],
  dispositions: {},
  routes: [
    { id: 'route.size', probe: { id: 'probe.size' }, breaks: ['break.size'] },
    { id: 'route.lookup', probe: { id: 'probe.lookup' }, breaks: ['break.lookup.a', 'break.lookup.b'] },
  ],
  probeRun: { sha, results: { 'probe.size': 'passed', 'probe.lookup': 'passed' } },
  breaksRun: { sha, results: { 'break.size': 'caught', 'break.lookup.a': 'caught', 'break.lookup.b': 'caught' } },
  ratchet: ['legacy.unknown.A', 'legacy.unknown.B'],
  uncovered: ['legacy.unknown.A', 'legacy.unknown.B'],
})

const key = (from, kind, to, provenance) => `${from} ${kind} ${to}${provenance ? ` ${provenance}` : ''}`
const fixtures = [
  { id: 'N01', rule: 'C1', subject: 'field:widgets.size', about: 'a duplicate node ID', patch: [{ op: 'add', path: 'nodes', value: { id: 'field:widgets.size', kind: 'field' } }] },
  { id: 'N02', rule: 'C1', subject: 'field:widgets.old', about: 'an alias without a target', patch: [{ op: 'add', path: 'aliases', value: { from: 'field:widgets.old', to: 'field:widgets.gone' } }] },
  { id: 'N03', rule: 'C1', subject: key('field:widgets.ghost', 'reads', 'fn:src/widgets.ts#read'), about: 'an edge to no node', patch: [{ op: 'add', path: 'edges', value: { from: 'field:widgets.ghost', kind: 'reads', to: 'fn:src/widgets.ts#read' } }] },
  { id: 'N04', rule: 'C4', subject: key(BOUNDARY, 'reads-unresolved', LOOKUP, 'unresolved:size'), about: 'a new unresolved read at a protected boundary', patch: [{ op: 'add', path: 'edges', value: { from: BOUNDARY, kind: 'reads-unresolved', to: LOOKUP, provenance: 'unresolved:size' } }] },
  { id: 'N05', rule: 'C5', subject: key('field:widgets.size', 'reads', 'fn:src/widgets.ts#read'), about: 'a declared edge disappeared', patch: [{ op: 'remove', path: 'edges', match: { from: 'field:widgets.size', kind: 'reads' } }] },
  { id: 'N06', rule: 'C7', subject: 'route.size', about: 'a red probe', patch: [{ op: 'set', path: 'probeRun/results/probe.size', value: 'failed' }] },
  { id: 'N07', rule: 'C7', subject: 'route.size', about: 'a skipped probe', patch: [{ op: 'set', path: 'probeRun/results/probe.size', value: 'skipped' }] },
  { id: 'N08', rule: 'C7', subject: 'route.size', about: 'a probe run with .only', patch: [{ op: 'set', path: 'probeRun/results/probe.size', value: 'only' }] },
  { id: 'N09', rule: 'C7', subject: 'route.size', about: 'a todo probe', patch: [{ op: 'set', path: 'probeRun/results/probe.size', value: 'todo' }] },
  { id: 'N10', rule: 'C7', subject: 'route.size', about: 'a probe missing from the run', patch: [{ op: 'unset', path: 'probeRun/results/probe.size' }] },
  { id: 'N11', rule: 'C7', subject: 'route.lookup', about: 'a break that did not fail by assertion', patch: [{ op: 'set', path: 'breaksRun/results/break.lookup.b', value: 'not-counted' }] },
  { id: 'N12', rule: 'C7', subject: 'route.lookup', about: 'a break the probe missed', patch: [{ op: 'set', path: 'breaksRun/results/break.lookup.a', value: 'missed' }] },
  { id: 'N13', rule: 'C7', subject: 'route.lookup', about: 'a base route removed without a removal record', patch: [{ op: 'remove', path: 'routes', match: { id: 'route.lookup' } }] },
  { id: 'N14', rule: 'C7', subject: 'route.lookup', about: 'a base route removed with a removal record below T3', patch: [{ op: 'remove', path: 'routes', match: { id: 'route.lookup' } }, { op: 'add', path: 'removals', value: { id: 'route.lookup', tier: 'T2' } }] },
  { id: 'N15', rule: 'C7', subject: 'route.size', about: 'a remapped probe', patch: [{ op: 'remove', path: 'routes', match: { id: 'route.size' } }, { op: 'add', path: 'routes', value: { id: 'route.size', probe: { id: 'probe.size.other' }, breaks: ['break.size'] } }, { op: 'set', path: 'probeRun/results/probe.size.other', value: 'passed' }] },
  { id: 'N16', rule: 'C7', subject: 'route.extra', about: 'a duplicated probe', patch: [{ op: 'add', path: 'routes', value: { id: 'route.extra', probe: { id: 'probe.size' }, breaks: ['break.size'] } }] },
  { id: 'N17', rule: 'C7', subject: 'route.size', about: 'a route without a break', patch: [{ op: 'remove', path: 'routes', match: { id: 'route.size' } }, { op: 'add', path: 'routes', value: { id: 'route.size', probe: { id: 'probe.size' }, breaks: [] } }] },
  { id: 'N18', rule: 'C7', subject: 'probeRun', about: 'results tied to another SHA', patch: [{ op: 'set', path: 'probeRun/sha', value: A }] },
  { id: 'N19', rule: 'C10', subject: 'legacy.unknown.C', about: 'swapped debt: B replaced by C at equal size', patch: [{ op: 'remove', path: 'ratchet', match: { v: 'legacy.unknown.B' } }, { op: 'add', path: 'ratchet', value: 'legacy.unknown.C' }, { op: 'remove', path: 'uncovered', match: { v: 'legacy.unknown.B' } }, { op: 'add', path: 'uncovered', value: 'legacy.unknown.C' }] },
  { id: 'N20', rule: 'C10', subject: 'ratchet', about: 'ratchet growth', patch: [{ op: 'add', path: 'ratchet', value: 'legacy.unknown.D' }, { op: 'add', path: 'uncovered', value: 'legacy.unknown.D' }] },
  { id: 'N21', rule: 'C10', subject: 'legacy.unknown.B', about: 'a ratchet entry no longer needed', patch: [{ op: 'remove', path: 'uncovered', match: { v: 'legacy.unknown.B' } }] },
]

writeFileSync(join(DIR, 'base.json'), canonical({ pred: snapshot(A), cand: snapshot(B) }))
writeFileSync(join(DIR, 'fixtures.json'), canonical({ fixtures }))
writeFileSync(join(DIR, 'ACCEPTED.json'), canonical({ about: 'Digests of the accepted negative fixtures, as an accepted release would record them.', digests: Object.fromEntries(fixtures.map((f) => [f.id, digestOf(f)])) }))
console.log(`${fixtures.length} fixtures written`)
