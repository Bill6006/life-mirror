import { describe, expect, it } from 'vitest'
import type { Forecast } from '../db'
import { forecastFact } from '../facts'
import { lineFor } from '../situations'
import { sheetOf } from '../situationFixtures'

// Intelligence Registry probe (S1, report-only): the route forecast bounds -> width -> the selected wide-forecast line
// (src/facts.ts forecastFact, src/situations.ts 'forecast-wide'). Invented forecast rows only. One input varies (hi); the
// point is the null control, which must change nothing the route decides.

const row = (over: Partial<Forecast> = {}): Forecast => ({ day: '2026-09-21', block: 'afternoon', horizon: 0, madeOn: '2026-09-21', model: 'probe', point: 46, lo: 30, hi: 62, whatIf: null, ...over })
const selected = (f: Forecast, actual: number | null = null) => lineFor(sheetOf([forecastFact({ block: 'afternoon', forecast: f, actual }, null)]), 'forecast-wide')

describe('probe.forecast-width', () => {
  it('positive control: the bounds set the width, and the width alone decides the wide-forecast line', () => {
    const wide = forecastFact({ block: 'afternoon', forecast: row({ hi: 62 }), actual: null }, null)
    const narrow = forecastFact({ block: 'afternoon', forecast: row({ hi: 50 }), actual: null }, null)
    expect(wide.values.width).toBe(32)
    expect(narrow.values.width).toBe(20)
    expect(selected(row({ hi: 62 }))?.situationId).toBe('forecast-wide')
    expect(selected(row({ hi: 50 }))).toBeNull()
    // The threshold's own edge: 30 points wide is selected, 29 is not.
    expect(selected(row({ hi: 60 }))?.situationId).toBe('forecast-wide')
    expect(selected(row({ hi: 59 }))).toBeNull()
  })

  it('null control: moving the point inside the bounds changes neither the width nor the selection', () => {
    for (const point of [31, 46, 61]) {
      expect(forecastFact({ block: 'afternoon', forecast: row({ point }), actual: null }, null).values.width).toBe(32)
      expect(selected(row({ point }))?.situationId).toBe('forecast-wide')
      expect(selected(row({ point, hi: 50 }))).toBeNull()
    }
  })
})
