import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { EXPECTED_FILE, loadTasks, score } from '../tools/brief-eval.mjs'
import { setsDigest, verifyBrief } from '../tools/brief.mjs'
import { ROOT } from '../tools/extract.mjs'

// S1 item 8, the briefs. On four invented tasks, each brief is scored against an answer key of mandatory facts, its
// reading cost is logged, its three sets are compared with the digests CI recomputes, and a changed tree must
// invalidate it.

// The evaluation runs in another process, asynchronously: a minute of synchronous work in a Vitest worker makes it
// time out calling the runner.
let results
let paged
const byId = (id) => results.find((r) => r.id === id)
beforeAll(async () => {
  const out = join(ROOT, 'intel/out/brief-eval/test-results.json')
  rmSync(out, { force: true })
  await new Promise((done, fail) => execFile(process.execPath, [join(ROOT, 'intel/tools/brief-eval.mjs'), '--json', out], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }, (e, stdout, stderr) => (existsSync(out) ? done() : fail(new Error(`${e?.message}\n${stdout}\n${stderr}`)))))
  ;({ results, paged } = JSON.parse(readFileSync(out, 'utf8')))
}, 900_000)

describe('the four tasks against the reviewed answer key', () => {
  it('runs every task', () => {
    expect(results.map((r) => r.id)).toEqual(loadTasks().tasks.map((t) => t.id))
  })

  for (const t of loadTasks().tasks) {
    it(`${t.id}: no mandatory fact is missed, and the status is one the key allows`, () => {
      const r = byId(t.id)
      expect(r.missing, JSON.stringify(r.missing)).toEqual([])
      expect(r.unsurfaced).toEqual([])
      expect(t.status).toContain(r.status)
    })
  }

  it('the unknown or missing-input case is never complete, and names its unresolved input and read', () => {
    const r = byId('task.unknown-input')
    expect(r.status).toBe('incomplete')
    expect(r.incomplete).toEqual(['an input is unresolved', 'a new unresolved read at a protected boundary'])
  })

  it('a key fact the brief lacks is counted as missed, unless the brief surfaces it as incomplete', () => {
    const r = byId('task.forecast-width').record
    const extra = [{ kind: 'protected-route', id: 'route.not-there' }]
    expect(score(r, extra, ['complete']).unsurfaced).toEqual(extra)
    const u = byId('task.unknown-input').record
    expect(score(u, extra, ['incomplete'])).toMatchObject({ missing: extra, unsurfaced: [] })
  })

  it('states the learning diff for the Move addition, from independent runs', () => {
    const f = byId('task.move-addition').record.mandatory.find((x) => x.kind === 'learning-diff')
    expect(f.id).toBe('T3')
    expect(f.text).toContain('96→97 live Moves, 119→120 tests, weight 27.65→27.95')
  })
})

describe('measurement', () => {
  it('logs every page and follow-up source read with its bytes, estimated tokens, repeats and elapsed time', () => {
    for (const r of results) {
      expect(r.reading.reads).toBeGreaterThanOrEqual(r.pages)
      expect(r.reading.pageTokens).toBeGreaterThan(0)
      expect(r.reading.tokens).toBe(r.reading.pageTokens + r.reading.sourceTokens)
      expect(typeof r.reading.repeats).toBe('number')
      expect(r.briefMs).toBeGreaterThan(0)
      expect(r.whole.bytes).toBeGreaterThan(0)
    }
  })
})

describe('binding', () => {
  it('the three sets match the digests CI recomputes', () => {
    const expected = JSON.parse(readFileSync(EXPECTED_FILE, 'utf8')).digests
    for (const r of results) expect(r.setsDigest, r.id).toBe(expected[r.id])
  })

  it('a change to the tree invalidates the brief; putting it back makes it valid again', () => {
    const r = byId('task.forecast-width').record
    const root = join(ROOT, 'intel/out/trees/task.forecast-width')
    expect(verifyBrief(r, { root })).toEqual({ valid: true, reasons: [] })
    const f = join(root, 'src/situations.ts')
    const before = readFileSync(f)
    writeFileSync(f, before.toString('utf8') + '\n// an invented edit\n')
    try {
      expect(verifyBrief(r, { root })).toEqual({ valid: false, reasons: ['the tree has changed since the brief'] })
    } finally {
      writeFileSync(f, before)
    }
    expect(verifyBrief(r, { root }).valid).toBe(true)
  })

  it('a paged brief never says complete, and every mandatory fact comes before everything else', () => {
    const r = paged
    expect(r.pages.length).toBeGreaterThan(1)
    expect(r.status).toBe('paged')
    const firstRest = r.pages.findIndex((p) => !p.mandatory)
    expect(r.pages.slice(0, firstRest).every((p) => p.mandatory)).toBe(true)
    const text = r.pages.map((p) => p.text).join('')
    expect(text.indexOf('Changed inputs')).toBeGreaterThan(text.lastIndexOf('* '))
    // The same tree gives the same sets, whatever the page size.
    expect(setsDigest(r)).toBe(byId('task.forecast-width').setsDigest)
  })
})

describe('the command line', () => {
  it('runs the learning diff itself when learner inputs change, so the Move brief states it and is not incomplete', async () => {
    const out = join(ROOT, 'intel/out/brief-eval/cli-move')
    rmSync(out, { recursive: true, force: true })
    const root = join(ROOT, 'intel/out/trees/task.move-addition')
    const args = [join(ROOT, 'intel/tools/brief.mjs'), '--root', root, '--base', loadTasks().base, '--out', out, 'brief']
    const stdout = await new Promise((done, fail) => execFile(process.execPath, args, { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 }, (e, o, er) => (e ? fail(new Error(`${e.message}\n${er}`)) : done(o))))
    expect(stdout).toContain('96→97 live Moves, 119→120 tests, weight 27.65→27.95')
    const cur = JSON.parse(readFileSync(join(out, 'current.json'), 'utf8'))
    const r = JSON.parse(readFileSync(join(out, cur.file), 'utf8'))
    expect(r.mandatory.find((f) => f.kind === 'learning-diff')).toMatchObject({ id: 'T3' })
    expect(r.status).not.toBe('incomplete')
    expect(setsDigest(r)).toBe(byId('task.move-addition').setsDigest)
  }, 240_000)
})
