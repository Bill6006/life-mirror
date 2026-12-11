// S1 items 1 and 2: deterministic derived output, and the typed boundary at the Worker's generic body.
import { describe, it, expect, beforeAll } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { extract, writeDerived } from '../tools/extract.mjs'
import { canonical } from '../lib/canonical.mjs'

let withAdapter, again, without, tmp
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'intel-extract-'))
  withAdapter = extract()
  again = extract()
  const none = join(tmp, 'no-adapters.json')
  writeFileSync(none, JSON.stringify({ adapters: [] }))
  without = extract({ adaptersFile: none })
  return () => rmSync(tmp, { recursive: true, force: true })
}, 120000)

const reads = (out, by) => out.edges.filter((e) => e.to === by)

describe('S1 item 1: determinism', () => {
  it('two runs give byte-identical derived files', () => {
    const a = writeDerived(withAdapter, join(tmp, 'a'))
    const b = writeDerived(again, join(tmp, 'b'))
    expect(a).toEqual(b)
    expect(readFileSync(join(tmp, 'a', 'edges.json'), 'utf8')).toBe(readFileSync(join(tmp, 'b', 'edges.json'), 'utf8'))
  })

  it('writes only repository-relative `/` paths and LF', () => {
    const text = canonical(withAdapter)
    expect(text).not.toMatch(/\r/)
    const root = process.cwd()
    for (const form of [root, root.replace(/\\/g, '/'), root.replace(/\\/g, '\\\\')]) expect(text).not.toContain(form)
    for (const e of withAdapter.edges) expect(`${e.from} ${e.to}`).not.toMatch(/\\/)
    for (const n of withAdapter.nodes) if (n.path) expect(n.path).toMatch(/^(src|worker)\//)
  })

  it('sorts every record', () => {
    const order = (list) => [...list].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
    const ids = withAdapter.nodes.map((n) => n.id)
    expect(ids).toEqual(order(ids))
    // The edges too, by their full key, provenance included; and each edge's lines.
    const keys = withAdapter.edges.map((e) => `${e.kind}|${e.from}|${e.to}|${e.provenance ?? ''}`)
    expect(keys).toEqual(order(keys))
    for (const e of withAdapter.edges) expect(e.lines).toEqual([...e.lines].sort((a, b) => a - b))
  })
})

describe('S1 item 2: the typed boundary', () => {
  const LOOKUP = 'fn:worker/src/lookups.ts#forecastLookup'

  it('with the adapter, forecasts.point and forecasts.lo resolve to the store\'s own fields', () => {
    const r = reads(withAdapter, LOOKUP)
    for (const f of ['point', 'lo']) {
      const e = r.find((x) => x.kind === 'reads' && x.from === `field:forecasts.${f}`)
      expect(e, f).toBeDefined()
      expect(e.provenance).toBe('adapter:adapter.worker.recordsOf')
    }
    expect(r.filter((x) => x.kind === 'reads-unresolved')).toEqual([])
  })

  it('with it removed, they appear as unresolved reads at the boundary, never dropped, and their callers carry it', () => {
    const r = reads(without, LOOKUP)
    expect(r.find((x) => x.from === 'field:forecasts.point')).toBeUndefined()
    const un = r.filter((x) => x.kind === 'reads-unresolved').map((x) => x.provenance)
    expect(un).toContain('unresolved:point')
    expect(un).toContain('unresolved:lo')
    const b = without.boundaries.find((x) => x.id === 'boundary:worker/src/turso.ts#RecordRow.body')
    expect(b.status).toBe('unresolved')
    expect(b.reads.filter((x) => x.by === LOOKUP).map((x) => x.field)).toEqual(expect.arrayContaining(['point', 'lo']))
    // forecastLookup is called by the lookup dispatcher; the unresolved provenance is carried up to it.
    const carried = without.edges.filter((e) => e.kind === 'carries-unresolved' && e.provenance === `via:${LOOKUP}`).map((e) => e.to)
    expect(carried).toContain('fn:worker/src/lookups.ts#answer')
  })

  it('removing the adapter changes the derived output: the two are told apart', () => {
    expect(canonical(withAdapter.edges)).not.toBe(canonical(without.edges))
  })
})
