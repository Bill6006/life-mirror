// The learning diff's measurement (S1 item 7, report-only). Copied into a tree extracted from git and run there by
// vite-node, in its own process, so it reads that tree's own catalogue, code, flags and IN_APP configuration: catalogue
// tests are set when the module loads. It prints one JSON document on stdout.
//
// Read-only: it builds an engine with no record, reads its totals and each test's allowance per rung, and renders the
// library's cards for named fixtures exactly as the Worker lists them for a model.

import { createHash } from 'node:crypto'

const sha = (s) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex')
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v)

const engine = await import('./src/repair/engine.ts')
const catalogue = await import('./src/catalogue.ts')
const library = await import('./worker/src/library.ts')
const libraryData = (await import('./src/library.json')).default
const brainShared = await import('./src/brainShared.ts')

const cfg = engine.IN_APP
const tid = (t) => `${t.moveId}|${t.target}|${t.window}`

const tests = catalogue.liveMoves.flatMap((m) => engine.testsOfMove(m.id).map((t) => ({ moveId: m.id, target: t.target, window: t.window }))).sort((a, b) => (tid(a) < tid(b) ? -1 : 1))
// One representative declaration (a declared extra test on the first live Move's first test): the allowance shares change with it.
const first = tests[0]
const DECLARATIONS = { none: [], one: first ? [{ moveId: first.moveId, target: first.target, window: first.window }] : [] }
const TIGHT = { none: {}, early: { early: true }, likely: { likely: true }, established: { established: true } }

const allowances = {}
const totals = {}
for (const [dName, declared] of Object.entries(DECLARATIONS)) {
  for (const [tName, tight] of Object.entries(TIGHT)) {
    const e = new engine.EngineB(() => 0.5, cfg, new Set(), declared)
    e.tight = { early: false, likely: false, established: false, ...tight }
    const state = `declared:${dName}|tight:${tName}`
    totals[state] = { allTests: e.allTests, allWeight: e.allWeight, alphaTest: e.alphaTest }
    allowances[state] = Object.fromEntries(tests.map((t) => [tid(t), e.ratesOf({ moveId: t.moveId, target: t.target, window: t.window })]))
  }
}

const statusOf = (m) => (catalogue.isProposed(m) ? 'proposed' : catalogue.isParked(m) ? 'parked' : catalogue.isPathOnly(m) ? 'path' : 'live')

// The library as the Worker loads it (admitted cards only, through its own loader) and lists it for a model.
const cards = await library.loadLibrary('https://invalid.example/library.json', async () => ({ ok: true, status: 200, json: async () => libraryData }))
const sheet = (facts) => ({ version: 1, day: '2026-09-21', builtAt: '', hour: 8, weeks: 3, days: 22, direction: null, said: [], facts: facts.map((tags, i) => ({ id: `fixture.${i}`, tags, text: '', values: {} })) })
const FIXTURES = {
  single: { facts: [['sleep']], limit: 12 },
  mixed: { facts: [['study', 'cue'], ['stress'], ['habit', 'plan']], limit: 12 },
  guarded: { facts: [['dating'], ['social']], limit: 12 },
  cutoff: { facts: [['study', 'cue'], ['stress'], ['habit', 'plan']], limit: 3 },
}
const libraryOut = {}
for (const [name, f] of Object.entries(FIXTURES)) {
  const picked = library.retrieve(cards, sheet(f.facts), f.limit)
  const text = library.cardLines(picked, brainShared.EVIDENCE_WORDING)
  libraryOut[name] = { ids: picked.map((c) => c.id), bytes: Buffer.byteLength(text, 'utf8'), sha256: sha(text) }
}

process.stdout.write(
  JSON.stringify(
    sorted({
      pid: process.pid,
      config: { name: 'IN_APP', sha256: sha(JSON.stringify(sorted(cfg))) },
      moves: { all: catalogue.moves.length, live: catalogue.liveMoves.length, status: Object.fromEntries(catalogue.moves.map((m) => [m.id, statusOf(m)])), conflicts: Object.fromEntries(catalogue.liveMoves.map((m) => [m.id, [...(m.conflicts ?? [])].sort()])) },
      catalogueTests: engine.CATALOGUE_TESTS,
      tests: tests.map((t) => ({ id: tid(t), moveId: t.moveId, weight: Math.max(catalogue.hasMove(t.moveId) ? catalogue.moveById(t.moveId).prior.effect : 0, 0.05) })),
      totals,
      allowances,
      library: libraryOut,
      unknown: {
        'offer floors': 'state-dependent: set by a record’s open tests and the learning week; no invented record here settles them',
        pooling: 'state-dependent: depends on the readings a record holds',
        visibility: 'state-dependent: depends on which tests a record has opened',
      },
    }),
  ) + '\n',
)
