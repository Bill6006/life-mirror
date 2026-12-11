#!/usr/bin/env node
// Evaluates the brief on the S1 tasks (item 8): each task is an invented change to the base commit, in its own scratch
// tree. For each: the brief's mandatory facts against the reviewed answer key (a miss counts unless the brief surfaces
// it as unresolved or incomplete), its status, the three sets and their digest (what CI recomputes), and the reading
// cost, every page and follow-up source read logged with its bytes and estimated tokens, beside the bytes of reading
// the same files whole.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical } from '../lib/canonical.mjs'
import { materialize } from '../lib/tree.mjs'
import { computeBrief, logRead, setsDigest, setsOf, tokensOf, usage } from './brief.mjs'
import { ROOT } from './extract.mjs'
import { extractTree, learningDiff, measure } from './learning-diff.mjs'

export const TASKS_FILE = join(ROOT, 'intel/fixtures/brief/tasks.json')
export const EXPECTED_FILE = join(ROOT, 'intel/fixtures/brief/expected-sets.json')

export const loadTasks = () => JSON.parse(readFileSync(TASKS_FILE, 'utf8'))

/** The learning diff's summary for a task that changes learner inputs, measured in independent processes. */
function learningSummary(base, task, out) {
  const q = measure(extractTree(base, join(out, 'learn-base'), []).dir)
  const c = measure(extractTree(base, join(out, `learn-${task.id}`), task.changes.filter((x) => x.kind === 'add-move' || x.kind === 'edit-card')).dir)
  const d = learningDiff(c, { predecessor: q, qualified: q })
  const p = d.vsPredecessor
  const w = p.denominators.allWeight
  return {
    tier: d.tier,
    summary: `${d.tier} (${d.reasons.join(', ')}): ${p.moves.live.base}→${p.moves.live.cand} live Moves, ${p.tests.count.base}→${p.tests.count.cand} tests, weight ${w.base.toFixed(2)}→${w.cand.toFixed(2)}; largest allowance drift ${(100 * p.maxRelativeDrift).toFixed(2)}% against the predecessor and the last qualified baseline alike.`,
  }
}

/**
 * A miss is a key fact the brief did not state. It is surfaced only when the brief is incomplete and says why that fact
 * is absent: the same kind stated as not run, or an unresolved input or read.
 */
export function score(record, key, allowed) {
  const has = (k) => record.mandatory.some((f) => f.kind === k.kind && f.id === k.id)
  const missing = key.filter((k) => !has(k))
  const why = (k) => record.mandatory.some((f) => (f.kind === k.kind && f.id === 'not-run') || f.kind === 'unresolved' || f.kind === 'unresolved-input')
  const unsurfaced = missing.filter((k) => !(record.status === 'incomplete' && why(k)))
  return { missing, unsurfaced, statusOk: allowed.includes(record.status) }
}

/** Reads the brief as an agent would: every page in order, then the source of each derived change, ±20 lines. */
function readAsAgent(record, root, log, digest) {
  for (const p of record.pages) logRead(log, digest, 'page', String(p.n), p.bytes)
  const nodes = record.sets.changed.flatMap((f) => f.nodes.map((id) => ({ id, path: f.path })))
  for (const n of nodes) {
    const line = Number((record.lines ?? {})[n.id] ?? 1)
    if (!existsSync(join(root, n.path)) || !/\.(ts|tsx)$/.test(n.path)) continue
    const lines = readFileSync(join(root, n.path), 'utf8').split('\n')
    const a = Math.max(1, line - 20)
    const b = Math.min(lines.length, line + 20)
    logRead(log, digest, 'source', `${n.path}:${a}-${b}`, Buffer.byteLength(lines.slice(a - 1, b).join('\n') + '\n', 'utf8'))
  }
  return usage(log, digest)
}

/** The bytes of reading, whole, every changed file and every file a protected route of the task passes through. */
function wholeFiles(record, root, routes) {
  const files = new Set(record.sets.changed.filter((f) => f.change !== 'removed').map((f) => f.path))
  for (const r of routes.filter((x) => record.sets.affected.routes.some((a) => a.id === x.id))) for (const c of [...(r.chain ?? []), ...(r.source ?? [])]) {
    const m = /^(?:fn|config|boundary):([^#]+)#/.exec(c)
    if (m) files.add(m[1])
  }
  let bytes = 0
  for (const f of files) if (existsSync(join(root, f))) bytes += readFileSync(join(root, f)).length
  return { files: [...files].sort(), bytes, tokens: tokensOf(bytes) }
}

export function evaluate({ only = null, out = join(ROOT, 'intel/out/brief-eval'), withLearning = true } = {}) {
  const spec = loadTasks()
  const routes = JSON.parse(readFileSync(join(ROOT, 'intel/registry/routes.json'), 'utf8')).routes
  mkdirSync(out, { recursive: true })
  const log = join(out, 'access.jsonl')
  rmSync(log, { force: true })
  const results = []
  for (const task of spec.tasks.filter((t) => !only || only.includes(t.id))) {
    const root = materialize(ROOT, spec.base, join(ROOT, 'intel/out/trees', task.id), task.changes)
    const learning = task.learning && withLearning ? learningSummary(spec.base, task, join(ROOT, 'intel/out/trees')) : null
    const started = performance.now()
    const record = computeBrief({ repo: ROOT, root, base: spec.base, learning })
    const briefMs = Math.round(performance.now() - started)
    const digest = setsDigest(record)
    const s = score(record, task.key, task.status)
    const reading = readAsAgent(record, root, log, `${task.id}:${digest}`)
    results.push({ id: task.id, status: record.status, incomplete: record.incomplete, statusOk: s.statusOk, missing: s.missing, unsurfaced: s.unsurfaced, setsDigest: digest, sets: setsOf(record), pages: record.pages.length, mandatoryBytes: record.pages.filter((p) => p.mandatory).reduce((a, p) => a + p.bytes, 0), briefMs, reading, whole: wholeFiles(record, root, routes), record })
  }
  return results
}

function main(argv) {
  const write = argv.includes('--write-expected')
  const setsOnly = argv.includes('--sets-only')
  const results = evaluate({ withLearning: !setsOnly })
  const expected = existsSync(EXPECTED_FILE) ? JSON.parse(readFileSync(EXPECTED_FILE, 'utf8')) : { digests: {} }
  let bad = 0
  for (const r of results) {
    const want = expected.digests[r.id]
    const match = want === r.setsDigest
    if (!setsOnly && (r.unsurfaced.length || !r.statusOk)) bad++
    if (!write && !match) bad++
    console.log(`${r.id}: ${r.status}; missed ${r.missing.length} (unsurfaced ${r.unsurfaced.length}); sets ${r.setsDigest.slice(7, 19)} ${write ? '(written)' : match ? 'match' : `DIFFER from ${String(want).slice(7, 19)}`}; pages ${r.pages}; brief ${r.briefMs} ms; read ${r.reading.tokens} tokens (${r.reading.reads} reads, ${r.reading.repeats} repeats) against ${r.whole.tokens} for the whole files`)
  }
  if (write) writeFileSync(EXPECTED_FILE, canonical({ about: 'The three sets of each S1 brief task, by digest, as computed on the builder’s machine. CI recomputes them on Ubuntu and must match.', base: loadTasks().base, digests: Object.fromEntries(results.map((r) => [r.id, r.setsDigest])) }))
  writeFileSync(join(ROOT, 'intel/out/brief-eval/summary.json'), JSON.stringify(results.map(({ record, sets, ...r }) => r), null, 2) + '\n')
  const json = argv.indexOf('--json')
  if (json !== -1) {
    // The full results, and one brief of the first task cut into small pages, for the test to read in another process.
    const spec = loadTasks()
    const paged = computeBrief({ repo: ROOT, root: join(ROOT, 'intel/out/trees', spec.tasks[0].id), base: spec.base, pageBytes: 400 })
    writeFileSync(resolve(argv[json + 1]), JSON.stringify({ results, paged }))
  }
  process.exitCode = bad ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(e.stack)
    process.exitCode = 2
  }
}
