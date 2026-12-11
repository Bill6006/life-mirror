#!/usr/bin/env node
// The brief (S1 item 8, report-only). `npm run intel -- brief [paths|symbols]` reads a tree
// against the accepted release and keeps three sets apart:
//   1. changed source inputs, each classified, disposed of as harmless, or shown as an unresolved boundary;
//   2. affected entities and sinks, including removed base routes and sinks whose own source did not change;
//   3. required obligations and tests: probe and break IDs, the learner contract, privacy tests, import-reached tests.
// Mandatory facts come first. The brief and its machine record are bound to the release, the tree digest and the tool
// and policy digests; a change to the tree invalidates it. Paged or incomplete, it never says "complete".

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical, digestOf, sha256 } from '../lib/canonical.mjs'
import { git, materialize, TREE_PATHS } from '../lib/tree.mjs'
import { extract, ROOT } from './extract.mjs'
import { extractTree, learningDiff, measure, summarize, workingTree } from './learning-diff.mjs'

export const TOOL_VERSION = 1
export const PAGE_BYTES = 6000
const SCOPE = [...TREE_PATHS, 'intel/registry', 'intel/tools', 'intel/lib', '.github/workflows']
const SKIP = /(^|\/)(node_modules|out)(\/|$)|\.tar$/

const norm = (p) => p.replace(/\\/g, '/')
// Text is compared with LF line ends, as git stores it; a file with a NUL in its first 8000 bytes is binary (git's own
// test) and is compared byte for byte.
const lfBytes = (buf) => (buf.subarray(0, 8000).includes(0) ? buf : Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8'))
const blobSha = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')

// --- The tree and its changed inputs ------------------------------------------------------------------------------

function walk(root, rel, out) {
  const abs = join(root, rel)
  if (!existsSync(abs) || SKIP.test(norm(rel))) return
  const st = statSync(abs)
  if (st.isDirectory()) for (const name of readdirSync(abs).sort()) walk(root, rel ? `${rel}/${name}` : name, out)
  else out.push(norm(rel))
}

/** The tree's files in scope, each with the git blob SHA of its LF-normalised bytes, and the scope entries it lacks. */
export function treeFiles(root) {
  const files = new Map()
  const present = SCOPE.filter((s) => existsSync(join(root, s)))
  for (const s of present) {
    const list = []
    walk(root, s, list)
    for (const f of list) files.set(f, blobSha(lfBytes(readFileSync(join(root, f)))))
  }
  return { files, present, unavailable: SCOPE.filter((s) => !present.includes(s)) }
}

/** The base commit's files in the same scope, with their blob SHAs (LF-normalised, as git stores text). */
export function baseFiles(repo, commit, present) {
  const out = git(repo, ['ls-tree', '-r', commit, '--', ...present]).toString('utf8')
  const files = new Map()
  for (const line of out.split('\n').filter(Boolean)) {
    const [meta, path] = line.split('\t')
    if (!SKIP.test(path)) files.set(path, meta.split(' ')[2])
  }
  return files
}

/** The tree digest a brief is bound to: every file in scope, by path and normalised content. */
export const treeDigest = (files) => digestOf([...files.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)))

export function changedFiles(base, tree) {
  const out = []
  const added = [...tree.keys()].filter((p) => !base.has(p))
  const removed = [...base.keys()].filter((p) => !tree.has(p))
  for (const p of [...tree.keys()].filter((p) => base.has(p) && base.get(p) !== tree.get(p))) out.push({ path: p, change: 'modified' })
  const renamedFrom = new Set()
  for (const p of added) {
    const from = removed.find((r) => !renamedFrom.has(r) && base.get(r) === tree.get(p))
    if (from) {
      renamedFrom.add(from)
      out.push({ path: p, change: 'renamed', from })
    } else out.push({ path: p, change: 'added' })
  }
  for (const p of removed.filter((r) => !renamedFrom.has(r))) out.push({ path: p, change: 'removed' })
  return out.sort((a, b) => (a.path < b.path ? -1 : 1))
}

// --- The graph ----------------------------------------------------------------------------------------------------

const ek = (e) => `${e.kind}|${e.from}|${e.to}|${e.provenance ?? ''}`

export function graphDiff(base, cand) {
  const b = new Map(base.nodes.map((n) => [n.id, n]))
  const c = new Map(cand.nodes.map((n) => [n.id, n]))
  const same = (x, y) => (x.fingerprint ?? null) === (y.fingerprint ?? null) && (x.value ?? null) === (y.value ?? null) && (x.path ?? null) === (y.path ?? null)
  const added = [...c.keys()].filter((id) => !b.has(id)).sort()
  const removed = [...b.keys()].filter((id) => !c.has(id)).sort()
  const changed = [...c.keys()].filter((id) => b.has(id) && !same(b.get(id), c.get(id))).sort()
  const be = new Set(base.edges.map(ek))
  const ce = new Set(cand.edges.map(ek))
  return { added, removed, changed, edgesAdded: cand.edges.filter((e) => !be.has(ek(e))), edgesRemoved: base.edges.filter((e) => !ce.has(ek(e))) }
}

/**
 * The impact closure, uncapped: from each seed, along data edges to readers (a field, table or config to the
 * callables that read it; a writer to the fields it writes, then their readers) and along calls to callers.
 */
export function closure(graph, seeds) {
  const readersOf = new Map()
  const callersOf = new Map()
  const writtenBy = new Map()
  const push = (m, k, v) => (m.get(k) ?? m.set(k, []).get(k)).push(v)
  for (const e of graph.edges) {
    if (e.kind === 'calls') push(callersOf, e.to, e.from)
    else if (e.kind === 'writes') push(writtenBy, e.to, e.from)
    else if (e.kind === 'reads' || e.kind === 'reads-record' || e.kind === 'reads-key' || e.kind === 'reads-config' || e.kind === 'reads-unresolved' || e.kind === 'carries-unresolved') push(readersOf, e.from, e.to)
  }
  const seen = new Map(seeds.map((s) => [s, null]))
  const queue = [...seeds]
  while (queue.length) {
    const x = queue.shift()
    for (const y of [...(readersOf.get(x) ?? []), ...(callersOf.get(x) ?? []), ...(writtenBy.get(x) ?? [])]) {
      if (!seen.has(y)) {
        seen.set(y, x)
        queue.push(y)
      }
    }
  }
  return seen
}

/** The first unresolved boundary on each affected path: an unresolved edge whose reader is in the impact set. */
function firstUnresolved(graph, impact) {
  const out = new Map()
  for (const e of graph.edges) {
    if ((e.kind === 'reads-unresolved' || e.kind === 'carries-unresolved') && impact.has(e.to)) {
      const k = `${e.from} -> ${e.to}`
      if (!out.has(k)) out.set(k, { boundary: e.from, reader: e.to, provenance: e.provenance ?? null })
    }
  }
  return [...out.values()].sort((a, b) => (a.reader < b.reader ? -1 : 1))
}

// --- Imports, for the tests a change reaches ------------------------------------------------------------------------

const IMPORT = /(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)|import\s*['"](\.[^'"]+)['"]/g

function importGraph(root, files) {
  const code = [...files.keys()].filter((p) => /\.(ts|tsx|mjs)$/.test(p))
  const set = new Set(files.keys())
  const resolveSpec = (from, spec) => {
    const dir = from.split('/').slice(0, -1).join('/')
    const raw = norm(join(dir, spec)).replace(/^\.\//, '')
    for (const c of [raw, `${raw}.ts`, `${raw}.tsx`, `${raw}.mjs`, `${raw}/index.ts`]) if (set.has(c)) return c
    return null
  }
  const importers = new Map()
  for (const p of code) {
    const text = readFileSync(join(root, p), 'utf8')
    for (const m of text.matchAll(IMPORT)) {
      const to = resolveSpec(p, m[1] ?? m[2] ?? m[3])
      if (to) (importers.get(to) ?? importers.set(to, new Set()).get(to)).add(p)
    }
  }
  return importers
}

function testsReaching(importers, changed) {
  const seen = new Set(changed)
  const queue = [...changed]
  while (queue.length) for (const i of importers.get(queue.shift()) ?? []) if (!seen.has(i)) (seen.add(i), queue.push(i))
  return [...seen].filter((p) => /\.test\.(ts|tsx|mjs)$/.test(p)).sort()
}

// --- Classification -------------------------------------------------------------------------------------------

function classify(f) {
  const p = f.path
  // Guard files first: probes are tests, and guard files too (5.2: T3).
  if (p.startsWith('src/intel-probes/') || p.startsWith('intel/') || p.startsWith('.github/workflows/') || p === 'scripts/unit-count.mjs') return { class: 'guard' }
  if (/\.test\.(ts|tsx|mjs)$/.test(p) || p.startsWith('e2e/')) return { class: 'test' }
  if (p === 'src/catalogue.json') return { class: 'catalogue-content' }
  if (p === 'src/library.json') return { class: 'library-content' }
  if (/^(src|worker\/src)\/.*\.(ts|tsx)$/.test(p)) return { class: 'source' }
  if (/\.md$/.test(p)) return { class: 'docs', disposition: 'harmless: documentation' }
  if (p === 'worker/wrangler.toml') return { class: 'unresolved', unresolved: 'the Worker’s vars and triggers are not extracted' }
  if (/(^|\/)(tsconfig[^/]*\.json|package\.json)$/.test(p)) return { class: 'unresolved', unresolved: 'build inputs are not extracted' }
  if (/^(src|worker\/src)\/.*\.json$/.test(p)) return { class: 'unresolved', unresolved: 'a content input with no declared consumer' }
  return { class: 'unresolved', unresolved: 'no supported classification' }
}

// --- The brief ----------------------------------------------------------------------------------------------------

const readJson = (p, fallback) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback)

function toolDigests(repo) {
  const files = []
  walk(repo, 'intel/tools', files)
  walk(repo, 'intel/lib', files)
  const policy = ['intel/registry/routes.json', 'intel/registry/breaks.json', 'intel/registry/adapters.json', 'intel/registry/content-inputs.json']
  const d = (list) => digestOf(list.filter((p) => existsSync(join(repo, p))).sort().map((p) => [p, sha256(lfBytes(readFileSync(join(repo, p))))]))
  return { tool: d(files.filter((p) => p.endsWith('.mjs'))), policy: d(policy) }
}

/** The base graph, extracted once per commit and kept under intel/out. */
export function baseGraph(repo, commit) {
  const dir = join(repo, 'intel/out/brief/base', commit)
  if (existsSync(join(dir, 'graph.json'))) return JSON.parse(readFileSync(join(dir, 'graph.json'), 'utf8'))
  const tree = materialize(repo, commit, join(repo, 'intel/out/trees', `base-${commit.slice(0, 12)}`))
  const g = extract({ root: tree, adaptersFile: join(repo, 'intel/registry/adapters.json') })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'graph.json'), JSON.stringify({ nodes: g.nodes, edges: g.edges }))
  return { nodes: g.nodes, edges: g.edges }
}

/**
 * Computes a brief for the tree at `root` against the accepted release `base` (a full commit). `repo` holds the git
 * history and the registry (routes, breaks, adapters, content inputs). `learning` is an optional summary of the
 * learning diff, computed by the caller when learner inputs changed.
 */
export function computeBrief({ repo = ROOT, root = ROOT, base, intents = [], learning = null, pageBytes = PAGE_BYTES, timeoutMs = 600_000, now = new Date() }) {
  const started = performance.now()
  const tree = treeFiles(root)
  const baseList = baseFiles(repo, base, tree.present)
  const digest = treeDigest(tree.files)
  const changes = changedFiles(baseList, tree.files)
  const routes = readJson(join(repo, 'intel/registry/routes.json'), { routes: [] }).routes
  const baseRoutes = (() => {
    try {
      return JSON.parse(git(repo, ['show', `${base}:intel/registry/routes.json`]).toString('utf8')).routes
    } catch {
      return []
    }
  })()
  const breaks = readJson(join(repo, 'intel/registry/breaks.json'), { breaks: [] }).breaks
  const content = readJson(join(repo, 'intel/registry/content-inputs.json'), { inputs: {} }).inputs
  const incomplete = []

  // The graphs: base from the accepted commit, candidate from the tree as it stands.
  const bg = baseGraph(repo, base)
  const cg = extract({ root, adaptersFile: join(repo, 'intel/registry/adapters.json') })
  const gd = graphDiff(bg, cg)
  const nodePath = new Map([...bg.nodes, ...cg.nodes].map((n) => [n.id, n.path ?? null]))
  const nodeLine = new Map([...bg.nodes, ...cg.nodes].map((n) => [n.id, n.line ?? null]))

  // Set 1: every changed input, classified, disposed of, or unresolved.
  const set1 = changes.map((f) => {
    const c = classify(f)
    const nodes = [...gd.added, ...gd.removed, ...gd.changed].filter((id) => nodePath.get(id) === f.path || nodePath.get(id) === f.from)
    const entry = { ...f, ...c, nodes }
    if (c.class === 'source' && nodes.length === 0) entry.disposition = 'harmless: no derived change (tokens, comments or layout only)'
    if (c.class === 'catalogue-content' || c.class === 'library-content') entry.consumers = content[f.path] ?? null
    return entry
  })
  // Fields and tables have no path; they change with their row types in src/db.ts.
  for (const id of [...gd.added, ...gd.removed, ...gd.changed]) if (!nodePath.get(id) && /^(field|table):/.test(id)) (set1.find((x) => x.path === 'src/db.ts') ?? { nodes: [] }).nodes.push(id)

  // Set 2: the uncapped impact set, protected route sinks, removed base routes.
  const seeds = [...new Set([...gd.added, ...gd.removed, ...gd.changed])]
  for (const f of set1) if (f.consumers) for (const s of f.consumers.seeds ?? []) seeds.push(s)
  const impact = closure(cg, seeds)
  for (const id of closure(bg, gd.removed).keys()) if (!impact.has(id)) impact.set(id, null)
  const changedPaths = new Set(set1.map((f) => f.path))
  const touches = (r) => [...(r.source ?? []), ...(r.chain ?? [])].some((x) => impact.has(x) || changedPaths.has(x.split(' ')[0]))
  const affectedRoutes = routes.filter(touches)
  const removedRoutes = baseRoutes.filter((r) => !routes.some((x) => x.id === r.id))
  const unresolvedPaths = firstUnresolved(cg, impact)
  const set2 = {
    entities: [...impact.keys()].sort(),
    routes: affectedRoutes.map((r) => ({ id: r.id, sink: r.sink })),
    removedRoutes: removedRoutes.map((r) => r.id),
    newUnresolved: gd.edgesAdded.filter((e) => e.kind === 'reads-unresolved').map((e) => ({ boundary: e.from, reader: e.to, provenance: e.provenance ?? null })),
  }

  // Set 3: obligations and tests.
  const learnerTouched = set1.some((f) => f.class === 'catalogue-content' || f.nodes.some((id) => /^(fn|config):src\/(repair\/|catalogue\.ts)/.test(id)))
  const libraryTouched = set1.some((f) => f.class === 'library-content')
  const importers = importGraph(root, tree.files)
  const reached = testsReaching(importers, [...changedPaths])
  const set3 = {
    probes: affectedRoutes.map((r) => r.probe.id),
    breaks: affectedRoutes.flatMap((r) => r.breaks),
    privacyTests: affectedRoutes.filter((r) => r.id.startsWith('route.privacy')).map((r) => `${r.probe.file} > ${r.probe.test}`),
    learner: learnerTouched || libraryTouched ? ['learning diff against both baselines (intel/tools/learning-diff.mjs)', ...(libraryTouched ? ['model-facing bytes on the library fixtures'] : [])] : [],
    reachedTests: reached,
    privateObligations: 'unavailable: private context is not read by a brief',
  }

  // Mandatory facts, first, in a fixed order.
  const facts = []
  const privacy = affectedRoutes.filter((r) => r.id.startsWith('route.privacy'))
  if (privacy.length) for (const r of privacy) facts.push({ kind: 'privacy-route', id: r.id, text: `Privacy route ${r.id} is affected: ${r.conditions}. Test: ${r.probe.file}.` })
  else facts.push({ kind: 'privacy-route', id: 'none', text: 'No declared privacy route is affected. A clean graph is not proof of privacy.' })
  for (const r of affectedRoutes) facts.push({ kind: 'protected-route', id: r.id, text: `Protected route ${r.id} is affected; its sink: ${r.sink}.` })
  for (const id of set2.removedRoutes) facts.push({ kind: 'removed-route', id, text: `Base route ${id} is missing: it needs a removal record passed at T3.` })
  if (learnerTouched || libraryTouched) {
    if (learning) facts.push({ kind: 'learning-diff', id: learning.tier, text: `Learning diff: ${learning.summary}` })
    else {
      facts.push({ kind: 'learning-diff', id: 'not-run', text: 'Learning inputs changed and the learning diff was not run: this brief is incomplete.' })
      incomplete.push('the learning diff was not run')
    }
  } else facts.push({ kind: 'learning-diff', id: 'none', text: 'No learner input changed.' })
  for (const id of gd.added.filter((x) => /^(field|table):/.test(x))) facts.push({ kind: 'new-node', id, text: `New stored ${id.split(':')[0]} ${id}: it needs a declaration, a ratchet entry or an "unknown" record (C3).` })
  for (const id of gd.removed.filter((x) => /^(field|table):/.test(x))) facts.push({ kind: 'removed-node', id, text: `Removed stored ${id.split(':')[0]} ${id}: it needs a removal record (T3).` })
  for (const u of set2.newUnresolved) facts.push({ kind: 'unresolved', id: `${u.boundary} -> ${u.reader}`, text: `A new unresolved read at ${u.boundary} in ${u.reader} (${u.provenance}).` })
  for (const u of unresolvedPaths.slice(0, 1)) facts.push({ kind: 'first-unresolved', id: u.boundary, text: `First unresolved boundary on an affected path: ${u.boundary}, reached by ${u.reader}${unresolvedPaths.length > 1 ? ` (and ${unresolvedPaths.length - 1} more readers)` : ''}.` })
  for (const f of set1.filter((x) => x.class === 'unresolved')) facts.push({ kind: 'unresolved-input', id: f.path, text: `${f.path} is unresolved: ${f.unresolved}.` })
  const targets = new Set()
  for (const f of set1) {
    if (f.path.startsWith('worker/')) targets.add('worker')
    else if (f.class === 'catalogue-content' || f.class === 'library-content') targets.add('content')
    else if (f.path.startsWith('src/') && f.class !== 'test' && !f.path.startsWith('src/intel-probes/')) targets.add('app')
  }
  for (const t of [...targets].sort()) facts.push({ kind: 'release-target', id: t, text: { app: 'Release target: the app (Pages, on a push to main).', worker: 'Release target: the Worker (deployed by the owner, before the app).', content: 'Release target: content the Worker reads from main, which reaches the Brain on the push, with no deploy.' }[t] })
  if (targets.has('worker') && (targets.has('app') || targets.has('content'))) facts.push({ kind: 'compatibility', id: 'worker-first', text: 'Compatibility: the Worker ships first, supporting the old and new protocol.' })
  const guards = set1.filter((f) => f.class === 'guard')
  if (guards.length) facts.push({ kind: 'guard-change', id: 'T3', text: `${guards.length} guard files changed (probes, the registry, its tools or workflows): T3, with the guard obtained independently from the accepted release (5.2).` })
  facts.push({ kind: 'evidence-age', id: 'graph', text: `Evidence: the graphs were computed now (${now.toISOString()}); no probe or break result is bound to this tree yet.` })
  for (const id of set3.probes) facts.push({ kind: 'required-test', id, text: `Required: probe ${id}.` })
  for (const id of set3.breaks) facts.push({ kind: 'required-test', id, text: `Required: break ${id} must fail its probe by assertion.` })
  for (const t of set3.privacyTests) facts.push({ kind: 'required-test', id: t, text: `Required: the privacy test ${t}.` })
  for (const l of set3.learner) facts.push({ kind: 'required-test', id: l.split(' (')[0], text: `Required: ${l}.` })
  facts.push({ kind: 'private-context', id: 'unavailable', text: 'Private context: unavailable to this brief.' })

  // Everything else: grouped, with counts and continuations.
  const rest = []
  rest.push(`Changed inputs (${set1.length}):`)
  for (const f of set1) rest.push(`- ${f.change} ${f.path}${f.from ? ` (from ${f.from})` : ''}: ${f.class}${f.disposition ? `, ${f.disposition}` : ''}${f.nodes.length ? `; ${f.nodes.length} derived changes: ${f.nodes.slice(0, 6).join(', ')}${f.nodes.length > 6 ? `, and ${f.nodes.length - 6} more (brief page)` : ''}` : ''}`)
  const bySink = new Map()
  for (const id of set2.entities) {
    const head = id.startsWith('fn:') ? id.split('#')[0] : id.split(':')[0]
    bySink.set(head, (bySink.get(head) ?? 0) + 1)
  }
  rest.push(`Affected entities (${set2.entities.length}), nominated by the closure (it never blocks), grouped by file:`)
  for (const [k, v] of [...bySink.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) rest.push(`- ${k}: ${v}`)
  rest.push(`Tests reached by imports (${reached.length}): ${reached.slice(0, 20).join(', ')}${reached.length > 20 ? `, and ${reached.length - 20} more in the machine record` : ''}`)
  rest.push(`Unresolved readers on affected paths: ${unresolvedPaths.length}.`)
  rest.push(`Unavailable domains: ${tree.unavailable.length ? tree.unavailable.join(', ') : 'none'}. Unknown coverage: what the extractor cannot see (runtime URLs, Worker vars, CSS) is not in the graph.`)
  if (intents.length) rest.push(`Intents named: ${intents.join(', ')}.`)

  // Pages: mandatory first, never cut; the rest after. Paged or incomplete is never complete.
  const pages = []
  let page = []
  let bytes = 0
  const add = (line, mandatory) => {
    const b = Buffer.byteLength(line, 'utf8') + 1
    if (bytes + b > pageBytes && page.length) {
      pages.push({ lines: page, mandatory: page.mandatory ?? false })
      page = []
      bytes = 0
    }
    if (mandatory) page.mandatory = true
    page.push(line)
    bytes += b
  }
  for (const f of facts) add(`* ${f.text}`, true)
  for (const l of rest) add(l, false)
  if (page.length) pages.push({ lines: page, mandatory: page.mandatory ?? false })
  const elapsed = Math.round(performance.now() - started)
  if (elapsed > timeoutMs) incomplete.push('the analysis passed its time limit')
  if (set1.some((f) => f.class === 'unresolved')) incomplete.push('an input is unresolved')
  if (set2.newUnresolved.length) incomplete.push('a new unresolved read at a protected boundary')
  const status = incomplete.length ? 'incomplete' : pages.length > 1 ? 'paged' : 'complete'

  const { tool, policy } = toolDigests(repo)
  const record = {
    version: TOOL_VERSION,
    bound: { release: base, tree: digest, tool, policy },
    status,
    incomplete,
    sets: { changed: set1, affected: set2, required: set3 },
    mandatory: facts,
    pages: pages.map((p, i) => ({ n: i + 1, mandatory: p.mandatory, bytes: Buffer.byteLength(p.lines.join('\n') + '\n', 'utf8'), text: p.lines.join('\n') + '\n' })),
    lines: Object.fromEntries(set1.flatMap((f) => f.nodes).filter((id) => nodeLine.get(id)).map((id) => [id, nodeLine.get(id)])),
    elapsedMs: elapsed,
  }
  return record
}

/** The three sets alone, in canonical bytes: what CI recomputes and compares. */
export function setsOf(record) {
  const s = record.sets
  return {
    changed: s.changed.map((f) => ({ path: f.path, change: f.change, class: f.class, nodes: [...f.nodes].sort(), disposition: f.disposition ?? null, unresolved: f.unresolved ?? null })),
    affected: { entities: s.affected.entities, routes: s.affected.routes.map((r) => r.id), removedRoutes: s.affected.removedRoutes, newUnresolved: s.affected.newUnresolved },
    required: { probes: s.required.probes, breaks: s.required.breaks, privacyTests: s.required.privacyTests, learner: s.required.learner, reachedTests: s.required.reachedTests },
  }
}

export const setsDigest = (record) => digestOf(setsOf(record))

/** Whether a brief still holds for the tree: the same tree, tool and policy. Every reason at once. */
export function verifyBrief(record, { repo = ROOT, root = ROOT } = {}) {
  const reasons = []
  const tree = treeFiles(root)
  if (treeDigest(tree.files) !== record.bound.tree) reasons.push('the tree has changed since the brief')
  const { tool, policy } = toolDigests(repo)
  if (tool !== record.bound.tool) reasons.push('the tool has changed')
  if (policy !== record.bound.policy) reasons.push('the policy has changed')
  return { valid: reasons.length === 0, reasons }
}

// --- Reading a brief, with every read measured --------------------------------------------------------------------

/** Tokens are estimated as one per four UTF-8 bytes: a measurement of reading cost, not a tokenizer's count. */
export const tokensOf = (bytes) => Math.ceil(bytes / 4)

/** Records one read (a page, the machine record, or a source range) in the access log; repeats are counted. */
export function logRead(logFile, recordDigest, kind, what, bytes, now = new Date()) {
  const prior = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
  const repeat = prior.some((x) => x.record === recordDigest && x.kind === kind && x.what === what)
  appendFileSync(logFile, JSON.stringify({ at: now.toISOString(), record: recordDigest, kind, what, bytes, tokens: tokensOf(bytes), repeat }) + '\n')
  return { bytes, tokens: tokensOf(bytes), repeat }
}

export function usage(logFile, recordDigest) {
  const rows = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.record === recordDigest) : []
  const sum = (k, f = () => true) => rows.filter(f).reduce((a, x) => a + x[k], 0)
  const t = rows.map((x) => Date.parse(x.at))
  return { reads: rows.length, repeats: rows.filter((x) => x.repeat).length, bytes: sum('bytes'), tokens: sum('tokens'), pageTokens: sum('tokens', (x) => x.kind === 'page'), sourceTokens: sum('tokens', (x) => x.kind === 'source'), elapsedMs: t.length ? Math.max(...t) - Math.min(...t) : 0 }
}

// --- The command line ---------------------------------------------------------------------------------------------

function main(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name)
    if (i === -1) return null
    const v = argv[i + 1]
    argv.splice(i, 2)
    return v
  }
  const repo = ROOT
  const root = resolve(opt('--root') ?? ROOT)
  const out = resolve(opt('--out') ?? join(ROOT, 'intel/out/brief'))
  const base = git(repo, ['rev-parse', '--verify', `${opt('--base') ?? 'origin/main'}^{commit}`]).toString('utf8').trim()
  mkdirSync(out, { recursive: true })
  const log = join(out, 'access.jsonl')
  const [cmd = 'brief', ...rest] = argv
  const current = join(out, 'current.json')
  if (cmd === 'brief') {
    let r = computeBrief({ repo, root, base, intents: rest })
    // Learner inputs changed: run the learning diff in independent processes (the accepted tree against this one),
    // then brief again with its summary. The last qualified baseline is the accepted one until qualification moves it.
    if (r.mandatory.some((f) => f.kind === 'learning-diff' && f.id === 'not-run')) {
      const trees = join(out, 'trees')
      const q = measure(extractTree(base, join(trees, 'accepted'), []).dir)
      const c = measure(workingTree(root, join(trees, 'candidate')).dir)
      r = computeBrief({ repo, root, base, intents: rest, learning: summarize(learningDiff(c, { predecessor: q, qualified: q })) })
    }
    const d = digestOf(r.bound)
    writeFileSync(join(out, `${d.slice(7, 23)}.json`), canonical(r))
    writeFileSync(current, canonical({ digest: d, file: `${d.slice(7, 23)}.json` }))
    const first = r.pages[0]
    logRead(log, d, 'page', '1', first.bytes)
    process.stdout.write(`Brief ${d.slice(7, 19)} (${r.status}${r.incomplete.length ? `: ${r.incomplete.join('; ')}` : ''}), page 1 of ${r.pages.length}. Sets: ${setsDigest(r).slice(7, 19)}.\n${first.text}`)
    if (r.pages.length > 1) process.stdout.write(`Continue: npm run intel -- page 2\n`)
  } else if (cmd === 'page' || cmd === 'record' || cmd === 'source' || cmd === 'verify' || cmd === 'usage' || cmd === 'sets') {
    const cur = readJson(current, null)
    if (!cur) throw new Error('no brief yet: run npm run intel -- brief')
    const r = JSON.parse(readFileSync(join(out, cur.file), 'utf8'))
    const v = verifyBrief(r, { repo, root })
    if (cmd === 'verify') {
      process.stdout.write(v.valid ? 'valid\n' : `invalidated: ${v.reasons.join('; ')}\n`)
      process.exitCode = v.valid ? 0 : 1
      return
    }
    if (!v.valid && cmd !== 'usage') throw new Error(`the brief is invalidated: ${v.reasons.join('; ')}. Run npm run intel -- brief again.`)
    if (cmd === 'page') {
      const p = r.pages[Number(rest[0]) - 1]
      if (!p) throw new Error(`no page ${rest[0]} (of ${r.pages.length})`)
      logRead(log, cur.digest, 'page', String(p.n), p.bytes)
      process.stdout.write(p.text + (p.n < r.pages.length ? `Continue: npm run intel -- page ${p.n + 1}\n` : ''))
    } else if (cmd === 'record') {
      const text = canonical(r)
      logRead(log, cur.digest, 'record', 'all', Buffer.byteLength(text, 'utf8'))
      process.stdout.write(text)
    } else if (cmd === 'source') {
      const [path, range = ''] = (rest[0] ?? '').split(':')
      const lines = readFileSync(join(root, path), 'utf8').split('\n')
      const [a, b] = range ? range.split('-').map(Number) : [1, lines.length]
      const text = lines.slice(a - 1, b || a).join('\n') + '\n'
      logRead(log, cur.digest, 'source', `${path}:${a}-${b || a}`, Buffer.byteLength(text, 'utf8'))
      process.stdout.write(text)
    } else if (cmd === 'usage') process.stdout.write(JSON.stringify(usage(log, cur.digest), null, 2) + '\n')
    else if (cmd === 'sets') process.stdout.write(canonical(setsOf(r)))
  } else throw new Error(`unknown command ${cmd}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(e.message)
    process.exitCode = 2
  }
}
