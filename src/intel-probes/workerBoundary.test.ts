import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { readBrainPrefs } from '../brainShared'
import type { Fact } from '../factTypes'
import { runLookup, type LookupCtx, type LookupQuery } from '../../worker/src/lookups'
import { accessFor, gatesFrom, type Catalogue } from '../../worker/src/retrieval'
import { APP, memoryStore } from '../../worker/src/turso'

// Intelligence Registry probe (S1, report-only): one Worker boundary, the generic record body (worker/src/turso.ts
// RecordRow.body) read through recordsOf and obj as forecasts.point and forecasts.lo, into the forecast lookup's fact
// (worker/src/lookups.ts forecastLookup). Invented rows in the Worker's in-memory store. One input varies (point, then
// lo); whatIf, which the lookup never reads, is the null control.

const D = '2026-11-12'
const NOW = new Date('2026-11-12T20:00:00.000Z')
type Mem = ReturnType<typeof memoryStore>
const access = accessFor('ask', gatesFrom({ hideFaith: false, privateInSelection: false }), readBrainPrefs(null))
const ctx = (store: Mem): LookupCtx => ({ store, catalogue: new Map() as Catalogue, a: access, day: D, now: NOW, timeZone: 'America/New_York', showPrivate: false, question: '' })
const Q: LookupQuery = { lookup: 'forecasts', date: D }

async function served(body: Record<string, unknown>): Promise<Fact> {
  const s = memoryStore()
  const row = { id: 1, day: D, block: 'morning', horizon: 0, madeOn: D, model: 'probe', point: 49, lo: 40, hi: 58, whatIf: null, ...body }
  s.put({ app: APP, store: 'forecasts', id: '1', day: D, body: JSON.stringify(row), updated_at: NOW.toISOString(), deleted: 0, synced_at: NOW.toISOString() })
  const r = await runLookup(ctx(s), Q)
  const f = r.facts.find((x) => x.id === `forecasts.${D}.morning.0`)
  // An assertion, not a throw: a break that stops the row being decoded must count as the probe failing.
  expect(f, 'the forecast fact is served').toBeDefined()
  return f as Fact
}

describe('probe.worker-boundary', () => {
  it('positive control: the stored point and lo reach the served fact', async () => {
    expect((await served({ point: 49 })).values.point).toBe(49)
    expect((await served({ point: 55 })).values.point).toBe(55)
    expect((await served({ lo: 40 })).values.lo).toBe(40)
    expect((await served({ lo: 33 })).values.lo).toBe(33)
    expect((await served({ point: 55, lo: 33 })).text).toContain('expect about 55 out of 100, in a range of 33 to 58')
  })

  it('null control: a field the lookup never reads changes nothing served', async () => {
    const a = await served({ whatIf: null })
    const b = await served({ whatIf: 71 })
    expect(a.values).toEqual(b.values)
    expect(a.text).toBe(b.text)
    expect(a.values.point).toBe(49)
  })
})
