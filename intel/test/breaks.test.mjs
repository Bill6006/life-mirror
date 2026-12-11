import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sha256 } from '../lib/canonical.mjs'
import { classify, loadTables, lock, occurrences, ROOT, runBreaks } from '../tools/breaks.mjs'

// The breaks runner's own checks (S1 item 3): a break counts only when the probe runs and fails by assertion. A
// generated fixture project under intel/out (never tracked) holds an invented subject, its probe and its tables, so no
// tracked file is ever patched by these tests.

const REL = 'intel/out/breaks-selftest'
const DIR = join(ROOT, REL)
const OUT = join(DIR, 'out')
// CRLF and a non-ASCII character in the subject: the restore must give back these exact bytes.
const SUBJECT = 'export function wide(lo, hi) {\r\n  return hi - lo >= 30\r\n}\r\n// “invented”\r\nexport function label(x) {\r\n  return x.name.toUpperCase()\r\n}\r\n'
const PROBE = `import { describe, expect, it } from 'vitest'
import { label, wide } from './subject.mjs'
describe('probe.fixture', () => {
  it('wide', () => {
    expect(wide(30, 62)).toBe(true)
    expect(wide(30, 50)).toBe(false)
  })
  it('label', () => {
    expect(label({ name: 'a' })).toBe('A')
  })
})
`
const CONFIG = `import { fileURLToPath } from 'node:url'
export default { test: { root: fileURLToPath(new URL('../../..', import.meta.url)), include: ['${REL}/**/*.probe.mjs'] } }
`
const probe = (describe) => ({ id: describe, file: `${REL}/subject.probe.mjs`, describe })
const ROUTES = {
  routes: [
    { id: 'route.fixture', probe: probe('probe.fixture'), breaks: ['b.valid', 'b.noop', 'b.syntax', 'b.typeerror', 'b.restate'] },
    { id: 'route.absent', probe: probe('probe.absent'), breaks: ['b.absent'] },
  ],
}
const f = `${REL}/subject.mjs`
const BREAKS = {
  breaks: [
    { id: 'b.valid', route: 'route.fixture', file: f, find: 'hi - lo >= 30', replace: 'true' },
    { id: 'b.noop', route: 'route.fixture', file: f, find: 'x.name.toUpperCase()', replace: 'x.name.toUpperCase().trim()' },
    { id: 'b.syntax', route: 'route.fixture', file: f, find: 'export function wide(', replace: 'export function wide((' },
    { id: 'b.typeerror', route: 'route.fixture', file: f, find: 'x.name.toUpperCase()', replace: 'x.nme.toUpperCase()' },
    { id: 'b.restate', route: 'route.fixture', file: f, find: 'text that is not there', replace: '' },
    { id: 'b.absent', route: 'route.absent', file: f, find: 'hi - lo >= 30', replace: 'true' },
  ],
}

let result
beforeAll(() => {
  rmSync(DIR, { recursive: true, force: true })
  mkdirSync(DIR, { recursive: true })
  writeFileSync(join(DIR, 'subject.mjs'), SUBJECT)
  writeFileSync(join(DIR, 'subject.probe.mjs'), PROBE)
  writeFileSync(join(DIR, 'vitest.config.mjs'), CONFIG)
  writeFileSync(join(DIR, 'routes.json'), JSON.stringify(ROUTES))
  writeFileSync(join(DIR, 'breaks.json'), JSON.stringify(BREAKS))
  result = runBreaks({ routesFile: join(DIR, 'routes.json'), breaksFile: join(DIR, 'breaks.json'), ids: BREAKS.breaks.map((b) => b.id), outDir: OUT, config: join(DIR, 'vitest.config.mjs') })
}, 180_000)
afterAll(() => rmSync(DIR, { recursive: true, force: true }))

const verdict = (id) => result.results.find((r) => r.id === id)

describe('the breaks runner on an invented fixture', () => {
  it('counts a break that fails the probe by assertion', () => {
    expect(result.baselines['probe.fixture'].verdict).toBe('green')
    expect(verdict('b.valid').verdict).toBe('caught')
  })

  it('calls a break the probe passes through missed', () => {
    expect(verdict('b.noop').verdict).toBe('missed')
  })

  it('does not count a syntax error, a thrown TypeError, or a probe with no test', () => {
    expect(verdict('b.syntax').verdict).toBe('not-counted')
    expect(verdict('b.syntax').reasons.join(' ')).toMatch(/failed outside its tests|no test of the probe ran/)
    expect(verdict('b.typeerror').verdict).toBe('not-counted')
    expect(verdict('b.typeerror').reasons.join(' ')).toMatch(/TypeError/)
    expect(verdict('b.absent').verdict).toBe('not-counted')
    expect(verdict('b.absent').reasons).toContain('no green baseline')
  })

  it('refuses a break whose text is not there exactly once, without running it', () => {
    expect(verdict('b.restate').verdict).toBe('restate')
    expect(existsSync(join(OUT, 'b.restate.json'))).toBe(false)
  })

  it('restores the patched file byte for byte, CRLF and all, and releases its lock', () => {
    expect(sha256(readFileSync(join(DIR, 'subject.mjs')))).toBe(sha256(Buffer.from(SUBJECT, 'utf8')))
    for (const r of result.results.filter((x) => 'restored' in x)) expect(r.restored).toBe(true)
    expect(existsSync(join(OUT, 'breaks.lock'))).toBe(false)
  })
})

describe('the runner refuses what it must', () => {
  const args = () => ({ routesFile: join(DIR, 'routes.json'), breaksFile: join(DIR, 'breaks.json'), outDir: OUT })
  it('an empty list, an unknown id, and tables that disagree', () => {
    expect(() => runBreaks({ ...args(), ids: [] })).toThrow(/no break named/)
    expect(() => runBreaks({ ...args(), ids: ['b.valid', 'b.nothing'] })).toThrow(/no such break: b\.nothing/)
    const bad = join(DIR, 'bad-breaks.json')
    writeFileSync(bad, JSON.stringify({ breaks: [...BREAKS.breaks, { id: 'b.stray', route: 'route.fixture', file: f, find: 'x', replace: 'y' }] }))
    expect(() => runBreaks({ ...args(), breaksFile: bad, ids: ['b.valid'] })).toThrow(/b\.stray is not listed by route\.fixture/)
  })

  it('a second runner in the same tree', () => {
    const release = lock(OUT)
    try {
      expect(() => lock(OUT)).toThrow(/another breaks runner holds/)
    } finally {
      release()
    }
  })
})

describe('classify reads a report strictly', () => {
  const p = { id: 'probe.x', file: 'src/intel-probes/x.test.ts', describe: 'probe.x' }
  const file = (assertionResults, message = '') => ({ testResults: [{ name: 'D:\\w\\src\\intel-probes\\x.test.ts', message, assertionResults }] })
  const t = (title, status, failureMessages = []) => ({ title, status, ancestorTitles: ['probe.x'], fullName: `probe.x ${title}`, failureMessages })
  it('caught only when every failure is an assertion; skipped, todo and errors are not counted', () => {
    expect(classify(file([t('a', 'failed', ['AssertionError: expected 1 to be 2'])]), p).verdict).toBe('caught')
    expect(classify(file([t('a', 'failed', ['AssertionError: x']), t('b', 'failed', ['TypeError: y'])]), p).verdict).toBe('not-counted')
    expect(classify(file([t('a', 'passed'), t('b', 'skipped')]), p).verdict).toBe('not-counted')
    expect(classify(file([t('a', 'todo')]), p).verdict).toBe('not-counted')
    expect(classify(file([t('a', 'failed', [])]), p).verdict).toBe('not-counted')
    expect(classify(file([], 'SyntaxError: Unexpected token'), p).reasons).toEqual(['the file failed outside its tests: SyntaxError: Unexpected token', 'no test of the probe ran'])
    expect(classify({ testResults: [] }, p).verdict).toBe('not-counted')
    expect(classify(file([t('a', 'passed')]), p).verdict).toBe('green')
  })
  it('does not count a break that also turns red what must stay green (a checker red on good input)', () => {
    const q = { ...p, mustStayGreen: ['checker.good'] }
    const good = (status) => ({ title: 'good', status, ancestorTitles: ['checker.good'], fullName: 'checker.good good', failureMessages: status === 'failed' ? ['AssertionError: not ok'] : [] })
    expect(classify(file([t('a', 'failed', ['AssertionError: x']), good('passed')]), q).verdict).toBe('caught')
    const red = classify(file([t('a', 'failed', ['AssertionError: x']), good('failed')]), q)
    expect(red.verdict).toBe('not-counted')
    expect(red.reasons).toEqual(['checker.good is not green: good (failed)'])
    expect(classify(file([t('a', 'failed', ['AssertionError: x'])]), q).reasons).toEqual(['no test of checker.good ran'])
  })
  it('reads only the probe’s own tests', () => {
    const other = { ...t('z', 'failed', ['TypeError: elsewhere']), ancestorTitles: ['another describe'] }
    expect(classify(file([t('a', 'failed', ['AssertionError: x']), other]), p).verdict).toBe('caught')
  })
})

describe('the real tables', () => {
  it('agree with each other, and every break text occurs once in its file', () => {
    const t = loadTables(join(ROOT, 'intel/registry/routes.json'), join(ROOT, 'intel/registry/breaks.json'))
    expect(t.problems).toEqual([])
    expect(t.routes.map((r) => r.id)).toEqual(['route.forecast-width', 'route.direct-read', 'route.worker-boundary', 'route.privacy.journal-switch', 'route.move-addition'])
    for (const b of t.breaks) expect(occurrences(readFileSync(join(ROOT, b.file), 'utf8'), b.find), b.id).toBe(1)
    for (const r of t.routes) expect(r.breaks.length, r.id).toBeGreaterThan(0)
  })
  it('the guard tables agree too, and every weakening text occurs once', () => {
    const t = loadTables(join(ROOT, 'intel/registry/guard-routes.json'), join(ROOT, 'intel/registry/guard-breaks.json'))
    expect(t.problems).toEqual([])
    expect(t.breaks).toHaveLength(17)
    for (const b of t.breaks) expect(occurrences(readFileSync(join(ROOT, b.file), 'utf8'), b.find), b.id).toBe(1)
    for (const r of t.routes) expect(r.probe.mustStayGreen).toEqual(['checker.good'])
  })
  it('the tools’ own tables agree, every tool has a break, and every break text occurs once', () => {
    const t = loadTables(join(ROOT, 'intel/registry/tool-routes.json'), join(ROOT, 'intel/registry/tool-breaks.json'))
    expect(t.problems).toEqual([])
    expect(t.breaks).toHaveLength(20)
    expect([...new Set(t.breaks.map((b) => b.file))].sort()).toEqual(['intel/tools/breaks.mjs', 'intel/tools/brief.mjs', 'intel/tools/extract.mjs', 'intel/tools/learning-diff.mjs', 'intel/tools/ledger.mjs', 'intel/tools/pin.mjs', 'intel/tools/release.mjs'])
    for (const b of t.breaks) expect(occurrences(readFileSync(join(ROOT, b.file), 'utf8'), b.find), b.id).toBe(1)
  })
})
