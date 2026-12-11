import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { allowanceDrift, commitOf, diffOne, extractTree, isEmpty, learningDiff, measure, ROOT } from '../tools/learning-diff.mjs'

// S1 item 7, the learning diff. Every version is its own tree, extracted from git at the commit S1 was cut from and
// changed only by invented changes, and measured in its own process (vite-node) with its own catalogue and IN_APP.
// Checked here: the totals an invented Move moves, each test's allowance per rung with its drift against the
// predecessor and the last qualified baseline, and a card's text edit seen as changed model-facing bytes.

const BASE = commitOf('809422ea1119ed49e8cc6399a61be528145d8a5f')
const TREES = join(ROOT, 'intel/out/trees')
const move = (n) => ({
  kind: 'add-move',
  move: {
    id: `intel-invented-move-${n}`,
    name: `Invented move ${n}`,
    family: 'ending',
    what: 'Invented for the learning diff; never shipped.',
    source: { who: 'Invented', what: 'Invented', year: 2026, strength: 'moderate' },
    minutes: 5,
    effort: 'low',
    needs: [],
    targets: [{ reading: 'mood', direction: 'up', window: 'laterToday' }],
    conflicts: [],
    replaces: [],
    countsToward: [],
    when: ['evening'],
    tags: { ingredients: ['short'], reward: [], intensity: 'low' },
    costToAssign: 'low',
    prior: { effect: 0.3, note: 'Invented.' },
  },
})
const PLAIN = 'declared:none|tight:none'

const m = {}
let edited
beforeAll(() => {
  const tree = (name, changes) => measure(extractTree(BASE, join(TREES, name), changes).dir)
  m.qualified = tree('qualified', [])
  m.again = tree('qualified-again', [])
  m.one = tree('one', [move(1)])
  m.two = tree('two', [move(1), move(2)])
  m.five = tree('five', [1, 2, 3, 4, 5].map(move))
  // A text-only edit to a card the single-tag fixture lists: its claim gains words, and nothing else changes.
  edited = m.qualified.library.single.ids[0]
  m.card = tree('card', [{ kind: 'edit-card', id: edited, field: 'claim', value: 'An invented sentence that replaces the claim.' }])
}, 600_000)

describe('independent runs', () => {
  it('each version ran in its own process, from its own tree, with the same IN_APP configuration', () => {
    const pids = Object.values(m).map((x) => x.pid)
    expect(new Set(pids).size).toBe(pids.length)
    expect(new Set(Object.values(m).map((x) => x.config.sha256)).size).toBe(1)
    expect(m.one.moves.live).toBe(m.qualified.moves.live + 1)
  })

  it('a tree measured twice gives the same measurement, and an empty diff that is T1', () => {
    const strip = ({ pid, ms, ...rest }) => rest
    expect(strip(m.again)).toEqual(strip(m.qualified))
    const d = learningDiff(m.again, { predecessor: m.qualified, qualified: m.qualified })
    expect(isEmpty(d.vsPredecessor)).toBe(true)
    expect(d).toMatchObject({ tier: 'T1', reasons: [] })
  })
})

describe('an invented Move addition', () => {
  it('reproduces 96→97 Moves, 119→120 tests and weight 27.65→27.95', () => {
    const d = diffOne(m.qualified, m.one)
    expect([d.moves.live.base, d.moves.live.cand]).toEqual([96, 97])
    expect([d.tests.count.base, d.tests.count.cand]).toEqual([119, 120])
    expect(d.denominators.allWeight.base).toBeCloseTo(27.65, 9)
    expect(d.denominators.allWeight.cand).toBeCloseTo(27.95, 9)
    expect(d.tests.added).toEqual(['intel-invented-move-1|mood|laterToday'])
    expect(d.tests.retired).toEqual([])
    expect(d.eligibility).toEqual({ 'intel-invented-move-1': { from: null, to: 'live' } })
  })

  it('reports every surviving test’s allowance per rung, in every declaration and tightening state', () => {
    const d = diffOne(m.qualified, m.one)
    const states = Object.keys(m.one.allowances).sort()
    expect(states).toHaveLength(8)
    expect(Object.keys(d.allowances).sort()).toEqual(states)
    const id = m.qualified.tests[0].id
    for (const rung of ['early', 'likely', 'est']) {
      const x = allowanceDrift(d, PLAIN, id, rung)
      // Each share is weight / allWeight: one more 0.30 in the denominator is a fall of 0.30 / 27.95.
      expect(x.rel).toBeCloseTo(27.65 / 27.95 - 1, 9)
      expect(x.abs).toBeLessThan(0)
    }
    expect(d.maxRelativeDrift).toBeGreaterThan(0.0107)
    expect(learningDiff(m.one, { predecessor: m.qualified, qualified: m.qualified })).toMatchObject({ tier: 'T3', reasons: ['a changed protected allocation', 'added tests', 'an eligibility change'] })
  })

  it('reports drift against both baselines: the predecessor’s step and the cumulative drift from the last qualified', () => {
    const d = learningDiff(m.two, { predecessor: m.one, qualified: m.qualified })
    const id = m.qualified.tests[0].id
    const step = allowanceDrift(d.vsPredecessor, PLAIN, id, 'est').rel
    const cumulative = allowanceDrift(d.vsQualified, PLAIN, id, 'est').rel
    const first = allowanceDrift(diffOne(m.qualified, m.one), PLAIN, id, 'est').rel
    expect(step).toBeCloseTo(27.95 / 28.25 - 1, 9)
    expect(cumulative).toBeCloseTo(27.65 / 28.25 - 1, 9)
    expect(1 + cumulative).toBeCloseTo((1 + first) * (1 + step), 12)
    expect(d.vsPredecessor.tests.added).toEqual(['intel-invented-move-2|mood|laterToday'])
    expect(d.vsQualified.tests.added).toEqual(['intel-invented-move-1|mood|laterToday', 'intel-invented-move-2|mood|laterToday'])
  })

  it('five additions of 0.30 compound to a 5.146% fall, with no step over about 1% (5.3: no percentage safe harbour)', () => {
    const d = diffOne(m.qualified, m.five)
    const rel = allowanceDrift(d, PLAIN, m.qualified.tests[0].id, 'est').rel
    expect(rel).toBeCloseTo(-0.05146, 5)
  })
})

describe('a text-only card edit', () => {
  it('is a change in model-facing bytes with unchanged IDs, and no learning change', () => {
    const d = learningDiff(m.card, { predecessor: m.qualified, qualified: m.qualified })
    expect(d.vsPredecessor.library.single).toMatchObject({ idsSame: true, bytesSame: false })
    expect(d.vsPredecessor.library.single.ids).toEqual(m.qualified.library.single.ids)
    expect(d.vsPredecessor.library.single.ids).toContain(edited)
    // A fixture that never lists the card is untouched.
    for (const [name, f] of Object.entries(m.qualified.library)) if (!f.ids.includes(edited)) expect(d.vsPredecessor.library[name], name).toBeUndefined()
    expect(d.vsPredecessor.tests).toEqual({ count: { base: 119, cand: 119, abs: 0, rel: 0 }, added: [], retired: [] })
    expect(d.vsPredecessor.allowances).toEqual({})
    expect(d).toMatchObject({ tier: 'T3', reasons: ['changed model-facing bytes'] })
  })
})

describe('what it cannot settle', () => {
  it('labels the state-dependent effects as unknown, with a reason', () => {
    expect(Object.keys(diffOne(m.qualified, m.one).unknown).sort()).toEqual(['offer floors', 'pooling', 'visibility'])
  })
})
