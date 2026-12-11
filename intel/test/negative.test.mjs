import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyPatch, check, obtainFixtures, runNegatives } from '../tools/check.mjs'
import { ROOT } from '../tools/breaks.mjs'

// S1 item 4, the negative checker control: a weakened checker that still passes good input must be caught by the
// accepted negative fixtures. The fixtures are obtained as the promoter obtains them, checked against
// the digests the accepted release recorded, and each must fail the checker on its intended rule and subject. The
// weakened checkers are the guard breaks in intel/registry/guard-breaks.json, run by intel/tools/breaks.mjs: under each,
// 'checker.good' must stay green while 'checker.negative' fails by assertion.

const DIR = join(ROOT, 'intel/fixtures/negative')
const read = (f) => JSON.parse(readFileSync(join(DIR, f), 'utf8'))
const base = read('base.json')
const accepted = read('ACCEPTED.json').digests
const fixtures = obtainFixtures(accepted, read('fixtures.json').fixtures)

describe('checker.good', () => {
  it('the checker is green on the good candidate, and the predecessor is good against itself', () => {
    expect(check(base.pred, base.cand)).toEqual({ ok: true, failures: [] })
    expect(check(base.pred, { ...base.pred })).toEqual({ ok: true, failures: [] })
  })
})

describe('checker.negative', () => {
  const results = runNegatives(check, base, fixtures)
  for (const r of results) {
    it(`${r.id} fails on ${r.rule} for ${r.subject}`, () => {
      expect(r.failures.map((x) => `${x.rule} ${x.subject}`), r.id).toContain(`${r.rule} ${r.subject}`)
      expect(r.hit).toBe(true)
    })
  }

  it('covers every rule the checker holds', () => {
    expect([...new Set(fixtures.map((f) => f.rule))].sort()).toEqual(['C1', 'C10', 'C4', 'C5', 'C7'])
  })

  it('does not count a checker that fails on the right rule for the wrong subject', () => {
    const wrongSubject = (pred, cand) => ({ ok: false, failures: check(pred, cand).failures.map((x) => ({ ...x, subject: `${x.subject}#elsewhere` })) })
    expect(runNegatives(wrongSubject, base, fixtures).filter((r) => r.hit)).toEqual([])
  })
})

describe('checker.guard', () => {
  it('refuses a fixture set the candidate changed, trimmed or padded', () => {
    const all = read('fixtures.json').fixtures
    expect(obtainFixtures(accepted, all)).toHaveLength(21)
    const edited = all.map((f) => (f.id === 'N19' ? { ...f, subject: 'legacy.unknown.Z' } : f))
    expect(() => obtainFixtures(accepted, edited)).toThrow(/accepted fixture N19 has changed/)
    expect(() => obtainFixtures(accepted, all.filter((f) => f.id !== 'N19'))).toThrow(/accepted fixture N19 is missing/)
    expect(() => obtainFixtures(accepted, [...all, { id: 'N99', rule: 'C1', subject: 'x', patch: [] }])).toThrow(/fixture N99 is not in the accepted set/)
  })

  it('applies a fixture to a copy, never to the base', () => {
    const before = JSON.stringify(base)
    applyPatch(base.cand, fixtures.find((f) => f.id === 'N19').patch)
    expect(JSON.stringify(base)).toBe(before)
    expect(() => applyPatch(base.cand, [{ op: 'remove', path: 'routes', match: { id: 'route.none' } }])).toThrow(/removes 0 items/)
  })
})
