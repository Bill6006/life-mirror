#!/usr/bin/env node
// The learning diff (S1 item 7, report-only). Each version runs independently, in
// its own process, from its own tree: the tree is extracted from git at a commit, invented changes are applied to it,
// and intel/tools/learning-measure.mjs runs there under vite-node with the tree's own catalogue, code and IN_APP config.
// The candidate is compared with two baselines: its immediate predecessor and the last qualified learning configuration.

import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyWorking } from '../lib/tree.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(HERE, '..', '..')
const TREE_PATHS = ['src', 'worker/src']

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${(r.stderr || r.stdout || '').trim().split('\n').slice(-5).join(' | ')}`)
  return r.stdout
}

/** A full 40-hex commit for a ref. */
export function commitOf(ref, root = ROOT) {
  return run('git', ['-C', root, 'rev-parse', '--verify', `${ref}^{commit}`]).trim()
}

/**
 * Applies invented changes to an extracted tree. Kinds: add-move (src/catalogue.json), edit-card (a card's field in
 * src/library.json). Nothing here is ever committed: the tree lives under intel/out.
 */
export function applyChanges(dir, changes) {
  for (const c of changes) {
    if (c.kind === 'add-move') {
      const p = join(dir, 'src/catalogue.json')
      const data = JSON.parse(readFileSync(p, 'utf8'))
      if (data.moves.some((m) => m.id === c.move.id)) throw new Error(`move ${c.move.id} already exists`)
      data.moves.push(c.move)
      writeFileSync(p, JSON.stringify(data, null, 2) + '\n')
    } else if (c.kind === 'edit-card') {
      const p = join(dir, 'src/library.json')
      const cards = JSON.parse(readFileSync(p, 'utf8'))
      const card = cards.find((x) => x.id === c.id)
      if (!card) throw new Error(`no card ${c.id}`)
      card[c.field] = c.value
      writeFileSync(p, JSON.stringify(cards, null, 2) + '\n')
    } else throw new Error(`unknown change ${c.kind}`)
  }
}

/** Extracts the tree at a commit into `dir` (src and worker/src only), applies changes, and copies the measure in. */
export function extractTree(commit, dir, changes = [], root = ROOT) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('a full commit SHA is required')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const name = `${dir.split(/[\\/]/).pop()}.tar`
  const tar = join(dir, '..', name)
  run('git', ['-C', root, 'archive', '--format=tar', '-o', tar, commit, ...TREE_PATHS])
  // Relative paths only: GNU tar reads "D:" in a path as a remote host.
  run('tar', ['-xf', `../${name}`], { cwd: dir })
  rmSync(tar, { force: true })
  applyChanges(dir, changes)
  copyFileSync(join(HERE, 'learning-measure.mjs'), join(dir, 'intel-measure.mjs'))
  return { commit, dir, changes }
}

/** Copies a working tree's own src and worker/src (uncommitted edits included) into `dir`, and the measure in. */
export function workingTree(root, dir) {
  copyWorking(root, dir, ['src', 'worker/src'])
  copyFileSync(join(HERE, 'learning-measure.mjs'), join(dir, 'intel-measure.mjs'))
  return { dir }
}

/** One line for a brief: the tier, its reasons, the totals and the largest drift. */
export function summarize(d) {
  const p = d.vsPredecessor
  const w = p.denominators.allWeight
  return {
    tier: d.tier,
    summary: `${d.tier} (${d.reasons.join(', ')}): ${p.moves.live.base}→${p.moves.live.cand} live Moves, ${p.tests.count.base}→${p.tests.count.cand} tests, weight ${w.base.toFixed(2)}→${w.cand.toFixed(2)}; largest allowance drift ${(100 * p.maxRelativeDrift).toFixed(2)}% against the predecessor and the last qualified baseline alike.`,
  }
}

/** Runs the measure in its own process, in the tree, with vite-node. */
export function measure(dir, root = ROOT) {
  const started = performance.now()
  const out = run(process.execPath, [join(root, 'node_modules', 'vite-node', 'vite-node.mjs'), '--root', dir, join(dir, 'intel-measure.mjs')], { cwd: dir, env: { ...process.env, FORCE_COLOR: '0' } })
  const line = out.trim().split('\n').pop()
  return { ...JSON.parse(line), ms: Math.round(performance.now() - started) }
}

const RUNGS = ['early', 'likely', 'est']

function drift(base, cand) {
  const abs = cand - base
  return { base, cand, abs, rel: base === 0 ? null : abs / base }
}

/** The diff of a candidate's measurement against one baseline's. */
export function diffOne(base, cand) {
  const bTests = new Map(base.tests.map((t) => [t.id, t]))
  const cTests = new Map(cand.tests.map((t) => [t.id, t]))
  const added = [...cTests.keys()].filter((id) => !bTests.has(id)).sort()
  const retired = [...bTests.keys()].filter((id) => !cTests.has(id)).sort()
  const surviving = [...cTests.keys()].filter((id) => bTests.has(id)).sort()
  const allowances = {}
  let maxRel = 0
  for (const state of Object.keys(cand.allowances).sort()) {
    for (const id of surviving) {
      const b = base.allowances[state]?.[id]
      const c = cand.allowances[state][id]
      if (!b) continue
      for (const r of RUNGS) {
        const d = drift(b[r], c[r])
        if (d.abs !== 0) {
          ;(allowances[state] ??= {})[id] = { ...((allowances[state] ?? {})[id] ?? {}), [r]: d }
          if (d.rel !== null) maxRel = Math.max(maxRel, Math.abs(d.rel))
        }
      }
    }
  }
  const status = {}
  for (const id of new Set([...Object.keys(base.moves.status), ...Object.keys(cand.moves.status)])) {
    if (base.moves.status[id] !== cand.moves.status[id]) status[id] = { from: base.moves.status[id] ?? null, to: cand.moves.status[id] ?? null }
  }
  const conflicts = {}
  for (const id of new Set([...Object.keys(base.moves.conflicts), ...Object.keys(cand.moves.conflicts)])) {
    if (JSON.stringify(base.moves.conflicts[id] ?? null) !== JSON.stringify(cand.moves.conflicts[id] ?? null)) conflicts[id] = { from: base.moves.conflicts[id] ?? null, to: cand.moves.conflicts[id] ?? null }
  }
  const library = {}
  for (const name of Object.keys(cand.library).sort()) {
    const b = base.library[name]
    const c = cand.library[name]
    const idsSame = JSON.stringify(b.ids) === JSON.stringify(c.ids)
    const bytesSame = b.sha256 === c.sha256
    if (!idsSame || !bytesSame) library[name] = { idsSame, bytesSame, ids: idsSame ? c.ids : { from: b.ids, to: c.ids }, bytes: { from: b.bytes, to: c.bytes } }
  }
  const t = (m) => m.totals['declared:none|tight:none']
  return {
    moves: { live: drift(base.moves.live, cand.moves.live), all: drift(base.moves.all, cand.moves.all) },
    tests: { count: drift(base.catalogueTests, cand.catalogueTests), added, retired },
    denominators: { allTests: drift(t(base).allTests, t(cand).allTests), allWeight: drift(t(base).allWeight, t(cand).allWeight) },
    configChanged: base.config.sha256 !== cand.config.sha256,
    allowances,
    maxRelativeDrift: maxRel,
    eligibility: status,
    conflicts,
    library,
    unknown: cand.unknown,
  }
}

/** Whether a one-baseline diff is empty: no learning change and identical model-facing bytes. */
export function isEmpty(d) {
  return d.tests.added.length === 0 && d.tests.retired.length === 0 && d.tests.count.abs === 0 && d.denominators.allWeight.abs === 0 && !d.configChanged && Object.keys(d.allowances).length === 0 && Object.keys(d.eligibility).length === 0 && Object.keys(d.conflicts).length === 0 && Object.keys(d.library).length === 0
}

/**
 * The learning diff against both baselines. T1 needs an empty diff (identical model-facing bytes included); a shifted
 * allocation, an eligibility change, a removed test or a changed prompt is T3 for now (5.3: no percentage safe harbour).
 */
export function learningDiff(cand, { predecessor, qualified }) {
  const vsPredecessor = diffOne(predecessor, cand)
  const vsQualified = diffOne(qualified, cand)
  const empty = isEmpty(vsPredecessor)
  const reasons = []
  if (Object.keys(vsPredecessor.allowances).length) reasons.push('a changed protected allocation')
  if (vsPredecessor.tests.retired.length) reasons.push('removed tests')
  if (vsPredecessor.tests.added.length) reasons.push('added tests')
  if (Object.keys(vsPredecessor.eligibility).length) reasons.push('an eligibility change')
  if (Object.keys(vsPredecessor.library).length) reasons.push('changed model-facing bytes')
  if (vsPredecessor.configChanged) reasons.push('a changed learner configuration')
  return { tier: empty ? 'T1' : 'T3', reasons, vsPredecessor, vsQualified }
}

/** One allowance's drift from a diff, for a state, test and rung. */
export const allowanceDrift = (d, state, id, rung) => d.allowances[state]?.[id]?.[rung] ?? null
