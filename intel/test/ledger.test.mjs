// S1 item 9: the hypothesis ledger, on invented ideas only.
import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { append, readLedger, verifyLedger, standing, history } from '../tools/ledger.mjs'
import { canonical, sha256 } from '../lib/canonical.mjs'

const ORIGIN_A = {
  id: 'idea.invented-a',
  question: 'Does an invented input change an invented outcome a day later?',
  mechanism: 'invented mechanism',
  rival: 'invented rival: the outcome follows the weekday',
  test: 'vary the input on an invented record, hold the weekday',
  subjects: [{ id: 'field.inventedStore.inputA', meaningRevision: 1 }, { id: 'reading.inventedOutcome', meaningRevision: 1 }],
  provenance: { path: 'invented/source.md', sha256: 'f'.repeat(64), revision: 'invented-rev-1' },
}
const ORIGIN_B = { ...ORIGIN_A, id: 'idea.invented-b', question: 'A second invented question', subjects: [{ id: 'field.inventedStore.retiredField', meaningRevision: 2 }] }

let dir
function build(dir, extra = []) {
  mkdirSync(join(dir, 'origins'), { recursive: true })
  const events = []
  for (const o of [ORIGIN_A, ORIGIN_B]) {
    const text = canonical(o)
    writeFileSync(join(dir, 'origins', `${o.id}.json`), text)
    append(events, { kind: 'origin', ideaId: o.id, originDigest: 'sha256:' + sha256(text), at: '2026-12-11T00:00:00Z' })
  }
  append(events, { kind: 'correction', ideaId: ORIGIN_A.id, field: 'rival', from: ORIGIN_A.rival, to: 'invented rival, corrected: the outcome follows the hour', why: 'invented correction', at: '2026-12-11T00:01:00Z' })
  for (const e of extra) append(events, e)
  writeFileSync(join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  return events
}
const RELEASE = {
  ids: new Set(['field.inventedStore.inputA', 'reading.inventedOutcome']),
  aliases: new Map(),
  removed: new Set(['field.inventedStore.retiredField']),
  shown: new Set(['field.inventedStore.inputA', 'reading.inventedOutcome']),
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'intel-ledger-'))
  return () => rmSync(dir, { recursive: true, force: true })
})

describe('S1 item 9: the hypothesis ledger', () => {
  it('holds as written, against its retained head', () => {
    const events = build(dir)
    const head = { seq: events.length, hash: events[events.length - 1].hash }
    const r = verifyLedger(readLedger(dir), head)
    expect(r.reasons).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('detects a history rewritten and re-chained from scratch, against the independently retained head', () => {
    const events = build(dir)
    const retained = { seq: events.length, hash: events[events.length - 1].hash }
    // Rewrite: drop the correction and re-chain every line, so the chain on its own holds.
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(join(dir, 'origins'), { recursive: true })
    const rewritten = []
    for (const o of [ORIGIN_A, ORIGIN_B]) {
      const text = canonical(o)
      writeFileSync(join(dir, 'origins', `${o.id}.json`), text)
      append(rewritten, { kind: 'origin', ideaId: o.id, originDigest: 'sha256:' + sha256(text), at: '2026-12-11T00:00:00Z' })
    }
    append(rewritten, { kind: 'result', ideaId: ORIGIN_A.id, verdict: 'supported', evidence: { release: 'R-invented', fixture: 'invented' }, at: '2026-12-11T00:01:00Z' })
    writeFileSync(join(dir, 'events.jsonl'), rewritten.map((e) => JSON.stringify(e)).join('\n') + '\n')
    const chainOnly = verifyLedger(readLedger(dir), { seq: rewritten.length, hash: rewritten[rewritten.length - 1].hash })
    expect(chainOnly.ok).toBe(true) // the rewrite is internally consistent
    const r = verifyLedger(readLedger(dir), retained)
    expect(r.ok).toBe(false)
    expect(r.reasons.join(' | ')).toMatch(/history was rewritten/)
  })

  it('detects an edited line, a cut history and a changed origin file, all at once', () => {
    const events = build(dir)
    const retained = { seq: events.length, hash: events[events.length - 1].hash }
    const lines = events.map((e) => JSON.stringify(e))
    lines[2] = lines[2].replace('invented correction', 'invented correction, edited')
    writeFileSync(join(dir, 'events.jsonl'), lines.slice(0, 3).join('\n') + '\n')
    writeFileSync(join(dir, 'origins', `${ORIGIN_B.id}.json`), canonical({ ...ORIGIN_B, question: 'changed afterwards' }))
    const r = verifyLedger(readLedger(dir), { ...retained, seq: retained.seq + 1 })
    expect(r.ok).toBe(false)
    const all = r.reasons.join(' | ')
    expect(all).toMatch(/event 3: hash does not match/)
    expect(all).toMatch(/history was cut/)
    expect(all).toMatch(/idea idea\.invented-b: its origin file changed/)
  })

  it('keeps an orphaned idea pending, never closed for absence', () => {
    build(dir)
    const s = standing(readLedger(dir), ORIGIN_B.id, RELEASE)
    expect(s.subjects[0]).toMatchObject({ live: false, removed: true })
    expect(s.status).toBe('pending')
  })

  it('never marks an idea verified on a successful join', () => {
    build(dir)
    const s = standing(readLedger(dir), ORIGIN_A.id, RELEASE)
    // Both subjects resolve and both carry "Shown to change it" in the release: the join succeeds in full.
    expect(s.join.linked).toBe(true)
    expect(s.join.routesShown).toEqual(['field.inventedStore.inputA', 'reading.inventedOutcome'])
    expect(s.status).toBe('untested')
  })

  it('keeps an original and its correction both retrievable', () => {
    build(dir)
    const h = history(readLedger(dir), ORIGIN_A.id)
    expect(h.original.rival).toBe(ORIGIN_A.rival)
    expect(h.corrections).toEqual([{ seq: 3, field: 'rival', from: ORIGIN_A.rival, to: 'invented rival, corrected: the outcome follows the hour', why: 'invented correction' }])
  })

  it('follows an alias to the renamed subject', () => {
    build(dir)
    const release = { ...RELEASE, ids: new Set(['field.inventedStore.inputRenamed', 'reading.inventedOutcome']), aliases: new Map([['field.inventedStore.inputA', 'field.inventedStore.inputRenamed']]), removed: new Set() }
    const s = standing(readLedger(dir), ORIGIN_A.id, release)
    expect(s.subjects[0]).toMatchObject({ id: 'field.inventedStore.inputA', now: 'field.inventedStore.inputRenamed', live: true })
    expect(s.status).toBe('untested')
  })
})
