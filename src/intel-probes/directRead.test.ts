import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { activeAims } from '../aimFlow'
import { db } from '../db'

// Intelligence Registry probe (S1, report-only): one direct read, the stored field aims.archivedAt -> activeAims
// (src/aimFlow.ts). Invented rows in a fake IndexedDB. One input varies (archivedAt); createdAt is the null control.

const seed = async (archivedAt: string | null, createdAt = '2026-09-01') => {
  await db.aims.add({ kind: 'person', stepMoveId: null, createdAt: '2026-09-01', archivedAt: null })
  await db.aims.add({ kind: 'practice', stepMoveId: null, createdAt, archivedAt })
}
const kinds = async () => (await activeAims()).map((a) => a.kind)

describe('probe.direct-read', () => {
  beforeEach(async () => {
    await db.delete()
    await db.open()
  })

  it('positive control: an aim whose archivedAt is set is left out; the same aim unarchived is read', async () => {
    await seed(null)
    expect(await kinds()).toEqual(['person', 'practice'])
    await db.delete()
    await db.open()
    await seed('2026-09-10')
    expect(await kinds()).toEqual(['person'])
  })

  it('null control: createdAt changes nothing the read returns', async () => {
    await seed(null, '2026-01-01')
    const first = await kinds()
    await db.delete()
    await db.open()
    await seed(null, '2026-09-20')
    expect(await kinds()).toEqual(first)
    expect(first).toEqual(['person', 'practice'])
  })
})
