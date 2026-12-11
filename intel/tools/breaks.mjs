#!/usr/bin/env node
// The Intelligence Registry's breaks runner (S1, report-only). For each named break: run its probe green as a baseline,
// apply the break's patch, run the probe again with Vitest's JSON report, and put the file back byte for byte.
// A break counts as caught only if the probe ran and failed by assertion: a syntax error,
// a missing or skipped test, a setup failure or any thrown error that is not an assertion does not count.
//
// Never build or deploy from a tree this runner is working in: it swaps source files in place.

import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256 } from '../lib/canonical.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(HERE, '..', '..')

/** Every occurrence of `find` in `text`. */
export function occurrences(text, find) {
  if (!find) return 0
  let n = 0
  for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + find.length)) n++
  return n
}

/** The routes and breaks, checked: every break names a route that lists it, and every route's breaks exist. */
export function loadTables(routesFile, breaksFile) {
  const routes = JSON.parse(readFileSync(routesFile, 'utf8')).routes
  const breaks = JSON.parse(readFileSync(breaksFile, 'utf8')).breaks
  const problems = []
  const routeById = new Map(routes.map((r) => [r.id, r]))
  const breakById = new Map()
  for (const b of breaks) {
    if (breakById.has(b.id)) problems.push(`duplicate break ${b.id}`)
    breakById.set(b.id, b)
    const r = routeById.get(b.route)
    if (!r) problems.push(`${b.id} names no route (${b.route})`)
    else if (!r.breaks.includes(b.id)) problems.push(`${b.id} is not listed by ${b.route}`)
  }
  for (const r of routes) for (const id of r.breaks) if (!breakById.has(id)) problems.push(`${r.id} lists a missing break ${id}`)
  const probeIds = routes.map((r) => r.probe.id)
  for (const id of probeIds) if (probeIds.indexOf(id) !== probeIds.lastIndexOf(id)) problems.push(`probe ${id} is used twice`)
  return { routes, breaks, routeById, breakById, problems: [...new Set(problems)] }
}

const norm = (p) => p.replace(/\\/g, '/')

/** The probe's own tests in a Vitest JSON report. */
function probeTests(file, probe) {
  // A probe names one test, one top-level describe, or neither: then every test in its file is the probe.
  return (file.assertionResults ?? []).filter((t) => (probe.test ? t.fullName === probe.test : probe.describe ? (t.ancestorTitles ?? [])[0] === probe.describe : true))
}

const isAssertion = (msg) => /^\s*AssertionError\b/.test(String(msg))

/**
 * What a Vitest JSON report says of one probe: green, caught (ran and failed by assertion only), or not counted, with
 * every reason at once. `missing` is used when the report has no entry for the probe's file.
 */
export function classify(report, probe) {
  const reasons = []
  const file = (report?.testResults ?? []).find((f) => norm(f.name).endsWith('/' + norm(probe.file)))
  if (!file) return { verdict: 'not-counted', reasons: ['the probe file did not run'], tests: [] }
  const tests = probeTests(file, probe)
  if (file.message && String(file.message).trim()) reasons.push(`the file failed outside its tests: ${String(file.message).split('\n')[0]}`)
  if (tests.length === 0) reasons.push('no test of the probe ran')
  const skipped = tests.filter((t) => t.status !== 'passed' && t.status !== 'failed')
  for (const t of skipped) reasons.push(`a probe test did not run (${t.status}): ${t.title}`)
  const failed = tests.filter((t) => t.status === 'failed')
  for (const t of failed) {
    const msgs = t.failureMessages ?? []
    if (msgs.length === 0 || !msgs.every(isAssertion)) reasons.push(`a probe test failed by an error, not an assertion: ${t.title}: ${String(msgs[0] ?? '').split('\n')[0]}`)
  }
  // Tests that must stay green under the break (item 4: a weakened checker is green on good input). One that fails
  // means the break is not an instance of what the probe is about, so it is not counted.
  for (const name of probe.mustStayGreen ?? []) {
    const kept = (file.assertionResults ?? []).filter((t) => (t.ancestorTitles ?? [])[0] === name)
    if (kept.length === 0) reasons.push(`no test of ${name} ran`)
    for (const t of kept) if (t.status !== 'passed') reasons.push(`${name} is not green: ${t.title} (${t.status})`)
  }
  const summary = tests.map((t) => ({ title: t.title, status: t.status, first: String((t.failureMessages ?? [])[0] ?? '').split('\n')[0] }))
  if (reasons.length) return { verdict: 'not-counted', reasons, tests: summary }
  if (failed.length === 0) return { verdict: 'green', reasons: [], tests: summary }
  return { verdict: 'caught', reasons: [], tests: summary }
}

/** Runs one probe file with Vitest's JSON reporter; the report, or null with the reason it could not be read. */
export function runProbe(root, probe, outFile, config) {
  rmSync(outFile, { force: true })
  const args = [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', probe.file, '--reporter=json', `--outputFile=${outFile}`]
  if (config) args.push('--config', config)
  const started = performance.now()
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...process.env, CI: 'true', FORCE_COLOR: '0' }, maxBuffer: 64 * 1024 * 1024 })
  const ms = Math.round(performance.now() - started)
  if (!existsSync(outFile)) return { report: null, ms, exit: r.status, error: `no JSON report (exit ${r.status}): ${(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' | ')}` }
  try {
    return { report: JSON.parse(readFileSync(outFile, 'utf8')), ms, exit: r.status, error: null }
  } catch (e) {
    return { report: null, ms, exit: r.status, error: `the JSON report could not be read: ${e.message}` }
  }
}

/** Writes bytes back, trying again for ten seconds (Windows can refuse a write while a reader holds the file). */
export function putBack(path, bytes) {
  const until = Date.now() + 10_000
  for (;;) {
    try {
      writeFileSync(path, bytes)
      if (sha256(readFileSync(path)) === sha256(bytes)) return
    } catch (e) {
      if (Date.now() > until) throw e
    }
    if (Date.now() > until) throw new Error(`could not restore ${path} byte for byte`)
    const t = Date.now() + 200
    while (Date.now() < t);
  }
}

/** Takes the runner's lock for a tree, or refuses: two runners in one tree swap each other's files. */
export function lock(dir) {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'breaks.lock')
  let fd
  try {
    fd = openSync(path, 'wx')
  } catch {
    throw new Error(`another breaks runner holds ${path}; if none is running, remove it by hand after checking git status`)
  }
  writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`)
  closeSync(fd)
  return () => rmSync(path, { force: true })
}

/**
 * Runs the named breaks. Refuses an empty list and an id that names nothing. Each probe is first run green on the
 * untouched tree; a break whose probe has no green baseline is not counted.
 */
export function runBreaks({ root = ROOT, routesFile, breaksFile, ids, outDir, config = null, log = () => {} }) {
  if (!Array.isArray(ids) || ids.length === 0) throw new Error('refused: no break named (an empty list would run everything)')
  const t = loadTables(routesFile, breaksFile)
  if (t.problems.length) throw new Error(`refused: the tables disagree:\n- ${t.problems.join('\n- ')}`)
  const unknown = ids.filter((id) => !t.breakById.has(id))
  if (unknown.length) throw new Error(`refused: no such break: ${unknown.join(', ')}`)
  mkdirSync(outDir, { recursive: true })
  const unlock = lock(outDir)
  const results = []
  const baselines = new Map()
  try {
    for (const id of ids) {
      const b = t.breakById.get(id)
      const route = t.routeById.get(b.route)
      const probe = route.probe
      const path = join(root, b.file)
      const original = readFileSync(path)
      const text = original.toString('utf8')
      const n = occurrences(text, b.find)
      if (n !== 1) {
        results.push({ id, route: route.id, probe: probe.id, verdict: 'restate', reasons: [`the break's text occurs ${n} times in ${b.file}, not once`] })
        log(`${id}: restate (${n} matches)`)
        continue
      }
      if (!baselines.has(probe.id)) {
        const base = runProbe(root, probe, join(outDir, `${probe.id}.baseline.json`), probe.config ? join(root, probe.config) : config)
        const c = base.report ? classify(base.report, probe) : { verdict: 'not-counted', reasons: [base.error] }
        baselines.set(probe.id, { ...c, ms: base.ms })
        log(`${probe.id}: baseline ${c.verdict} (${base.ms} ms)`)
      }
      const base = baselines.get(probe.id)
      if (base.verdict !== 'green') {
        results.push({ id, route: route.id, probe: probe.id, verdict: 'not-counted', reasons: ['no green baseline', ...base.reasons] })
        continue
      }
      let run
      try {
        writeFileSync(path, Buffer.from(text.replace(b.find, () => b.replace), 'utf8'))
        run = runProbe(root, probe, join(outDir, `${id}.json`), probe.config ? join(root, probe.config) : config)
      } finally {
        putBack(path, original)
      }
      const restored = sha256(readFileSync(path)) === sha256(original)
      if (!restored) throw new Error(`${b.file} was not restored byte for byte after ${id}: stop and look at the file`)
      const c = run.report ? classify(run.report, probe) : { verdict: 'not-counted', reasons: [run.error], tests: [] }
      // A break the probe passes through is missed; a red that is not an assertion is not counted.
      const verdict = c.verdict === 'green' ? 'missed' : c.verdict
      results.push({ id, route: route.id, probe: probe.id, verdict, reasons: c.reasons, tests: c.tests, ms: run.ms, restored })
      log(`${id}: ${verdict} (${run.ms} ms)`)
    }
  } finally {
    unlock()
  }
  return { at: new Date().toISOString(), baselines: Object.fromEntries(baselines), results }
}

function main(argv) {
  const opts = { routes: join(ROOT, 'intel/registry/routes.json'), breaks: join(ROOT, 'intel/registry/breaks.json'), out: join(ROOT, 'intel/out/breaks'), config: null, all: false }
  const ids = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--routes') opts.routes = resolve(argv[++i])
    else if (a === '--breaks') opts.breaks = resolve(argv[++i])
    else if (a === '--out') opts.out = resolve(argv[++i])
    else if (a === '--config') opts.config = resolve(argv[++i])
    else if (a === '--all') opts.all = true
    else ids.push(a.trim())
  }
  const t = loadTables(opts.routes, opts.breaks)
  const chosen = opts.all ? t.breaks.map((b) => b.id) : ids
  const r = runBreaks({ routesFile: opts.routes, breaksFile: opts.breaks, ids: chosen, outDir: opts.out, config: opts.config, log: (s) => console.log(s) })
  writeFileSync(join(opts.out, 'summary.json'), JSON.stringify(r, null, 2) + '\n')
  const counts = r.results.reduce((m, x) => ({ ...m, [x.verdict]: (m[x.verdict] ?? 0) + 1 }), {})
  console.log(`summary: ${r.results.length} breaks: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}`)
  process.exitCode = r.results.every((x) => x.verdict === 'caught') ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(e.message)
    process.exitCode = 2
  }
}
