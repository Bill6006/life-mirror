import { afterEach, describe, expect, it, vi } from 'vitest'

// Intelligence Registry probe (S1, report-only): one Move addition, catalogue.json moves -> liveMoves -> the learner's
// totals (CATALOGUE_TESTS, the engine's allWeight) -> each test's share of the error rate (src/repair/engine.ts). The
// added Move is invented, held in memory by a mock of the catalogue, never written. A proposed Move is the null control:
// it is not live, so it must change nothing.

interface Totals {
  tests: number
  weight: number
  alphaTest: number
  share: number
}

const INVENTED = {
  id: 'intel-probe-invented-move',
  name: 'Invented probe move',
  family: 'ending',
  what: 'An invented entry for the registry probe; never shipped.',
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
}

async function totals(extra: Record<string, unknown> | null): Promise<Totals> {
  vi.resetModules()
  if (extra) {
    const real = (await vi.importActual<{ default: { moves: unknown[] } }>('../catalogue.json')).default
    vi.doMock('../catalogue.json', () => ({ default: { ...real, moves: [...real.moves, extra] } }))
  } else vi.doUnmock('../catalogue.json')
  const engine = await import('../repair/engine')
  const e = new engine.EngineB(() => 0.5, engine.IN_APP) as unknown as { allTests: number; allWeight: number; alphaTest: number }
  // The share an existing Move's test is given, read through the engine's own rule (weight / allWeight).
  const known = 'todo-list-before-bed'
  const rates = (e as unknown as { ratesOf(t: { moveId: string }): { est: number } }).ratesOf({ moveId: known })
  return { tests: engine.CATALOGUE_TESTS, weight: e.allWeight, alphaTest: e.alphaTest, share: rates.est }
}

describe('probe.move-addition', () => {
  afterEach(() => {
    vi.doUnmock('../catalogue.json')
    vi.resetModules()
  })

  it('positive control: an invented live Move adds its test and its weight, and every other test’s share falls', async () => {
    const before = await totals(null)
    const after = await totals(INVENTED)
    expect(after.tests).toBe(before.tests + 1)
    expect(after.weight).toBeCloseTo(before.weight + 0.3, 10)
    expect(after.alphaTest).toBeLessThan(before.alphaTest)
    expect(after.share).toBeLessThan(before.share)
  })

  it('null control: the same Move, proposed and so not live, changes nothing', async () => {
    const before = await totals(null)
    const proposed = await totals({ ...INVENTED, status: 'proposed' })
    expect(proposed).toEqual(before)
    expect(before.tests).toBeGreaterThan(0)
  })
})
