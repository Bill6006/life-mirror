// The derived layer, S1's report-only slice. The TypeScript compiler API, pinned to the
// repository's own TypeScript, reads the app and the Worker and writes deterministic indexes:
//
//   nodes     tables, fields (table-qualified), callables (each with its roles), configuration, boundaries
//   edges     field reads and writes, record-level reads and writes, key reads, config reads, calls
//   boundary  each generic Worker body: resolved through a declared typed adapter, or unresolved, with the reads
//             downstream of it and every caller above it carrying that provenance; never dropped
//
// Output: intel/out/derived/*.json and HASHES.txt, canonical bytes (sorted, `/` paths, LF). Nothing is changed in the
// app. Usage: node intel/tools/extract.mjs [--adapters <file>] [--out <dir>]
import ts from 'typescript'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical, sha256, repoPath, byKey, lf } from '../lib/canonical.mjs'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const READ_METHODS = new Set(['get', 'where', 'toArray', 'each', 'filter', 'orderBy', 'count', 'first', 'last', 'bulkGet', 'reverse', 'limit', 'offset', 'sortBy', 'primaryKeys', 'keys', 'equals', 'anyOf', 'between', 'above', 'below', 'aboveOrEqual', 'belowOrEqual', 'startsWith', 'noneOf', 'and', 'or', 'toCollection', 'eachPrimaryKey', 'eachKey'])
const WRITE_METHODS = new Set(['put', 'add', 'update', 'bulkPut', 'bulkAdd', 'bulkUpdate', 'delete', 'bulkDelete', 'clear', 'modify', 'upsert'])
const ARRAY_PASS = new Set(['filter', 'sort', 'slice', 'concat', 'reverse', 'toSorted', 'toReversed'])
const ARRAY_CB = new Set(['map', 'filter', 'find', 'findLast', 'some', 'every', 'forEach', 'sort', 'flatMap', 'reduce', 'findIndex', 'toSorted'])

function domainOf(path) {
  const p = path.split('/')
  if (p[0] === 'worker') return 'worker'
  if (p[1] === 'repair') return 'learning'
  return 'app'
}

/** Builds a program from a tsconfig, its test files left out. */
function programOf(root, tsconfig) {
  const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')) } }
  const parsed = ts.getParsedCommandLineOfConfigFile(join(root, tsconfig), {}, host)
  const roots = parsed.fileNames.filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f) && !/\.d\.ts$/.test(f) && !/(^|\/)(e2e|intel-probes)\//.test(f.replace(/\\/g, '/')) && !/(vite|playwright)\.config\.ts$/.test(f))
  return ts.createProgram(roots.sort(), parsed.options)
}

/**
 * The typed adapters declared for generic Worker bodies (3.3). An adapter says: a call to `function` with a string
 * literal at `storeArg` yields rows whose `bodyField`, once decoded by `decoder`, is a row of that store, typed by the
 * app's own Dexie row type of the same name. Without one, the same reads are emitted as unresolved.
 */
function loadAdapters(file) {
  if (!file || !existsSync(file)) return []
  return JSON.parse(readFileSync(file, 'utf8')).adapters ?? []
}

export function extract({ adaptersFile = join(ROOT, 'intel/registry/adapters.json'), root = ROOT } = {}) {
  const adapters = loadAdapters(adaptersFile)
  const nodes = new Map()
  const edges = new Map()
  const boundaryReads = []
  const callsOut = new Map() // callable -> Set(callable)
  const addNode = (n) => {
    if (!nodes.has(n.id)) nodes.set(n.id, n)
    return nodes.get(n.id)
  }
  const addEdge = (e) => {
    const key = `${e.kind}|${e.from}|${e.to}|${e.provenance ?? ''}`
    const had = edges.get(key)
    if (had) {
      if (!had.lines.includes(e.line)) had.lines.push(e.line)
    } else edges.set(key, { kind: e.kind, from: e.from, to: e.to, lines: [e.line], ...(e.provenance ? { provenance: e.provenance } : {}) })
  }

  // --- The app: tables and their row types.
  const app = programOf(root, 'tsconfig.json')
  const appChecker = app.getTypeChecker()
  const tables = new Map() // table -> { rowKey, fields }
  const rowTypes = new Map() // rowKey -> [table]
  const dbFile = app.getSourceFile(join(root, 'src/db.ts'))
  ts.forEachChild(dbFile, function visit(n) {
    if (ts.isClassDeclaration(n) && n.heritageClauses?.some((h) => h.types.some((t) => t.expression.getText() === 'Dexie'))) {
      for (const m of n.members) {
        if (!ts.isPropertyDeclaration(m) || !m.type || !ts.isTypeReferenceNode(m.type) || m.type.typeName.getText() !== 'Table') continue
        const table = m.name.getText()
        const rowType = appChecker.getTypeFromTypeNode(m.type.typeArguments[0])
        const sym = rowType.aliasSymbol ?? rowType.getSymbol()
        const rowKey = sym ? appChecker.getFullyQualifiedName(sym) : `anon:${table}`
        const fields = appChecker.getPropertiesOfType(rowType).map((p) => p.getName()).sort()
        tables.set(table, { rowKey, fields })
        rowTypes.set(rowKey, [...(rowTypes.get(rowKey) ?? []), table])
        addNode({ id: `table:${table}`, kind: 'table', table, rowType: rowKey.replace(/^".*"\./, ''), capabilities: ['holdsRecords'] })
        for (const f of fields) addNode({ id: `field:${table}.${f}`, kind: 'field', table, field: f })
      }
    }
  })

  // --- Both programs: callables, edges, configuration.
  for (const [label, program] of [['app', app], ['worker', programOf(root, 'worker/tsconfig.json')]]) {
    const checker = program.getTypeChecker()
    const configSyms = new Map() // symbol -> config id
    const callableOfDecl = new Map() // declaration node -> callable id
    const files = program.getSourceFiles().filter((sf) => !sf.isDeclarationFile && !sf.fileName.includes('node_modules'))
    // Pass 1: configuration constants and named callables.
    for (const sf of files) {
      const path = repoPath(root, sf.fileName)
      for (const st of sf.statements) {
        if (ts.isVariableStatement(st) && st.declarationList.flags & ts.NodeFlags.Const) {
          for (const d of st.declarationList.declarations) {
            if (!ts.isIdentifier(d.name) || !/^[A-Z][A-Z0-9_]{2,}$/.test(d.name.text) || !d.initializer) continue
            if (!isConfigLiteral(d.initializer)) continue
            const id = `config:${path}#${d.name.text}`
            addNode({ id, kind: 'config', path, name: d.name.text, value: tokensOf(d.initializer, sf), capabilities: ['isConfig'] })
            configSyms.set(checker.getSymbolAtLocation(d.name), id)
          }
        }
      }
      const name = (n, parent) => callableName(n, parent, sf)
      ts.forEachChild(sf, function walk(n) {
        if (isCallableLike(n)) {
          const nm = name(n, n.parent)
          if (nm) {
            const id = `fn:${path}#${nm}`
            callableOfDecl.set(n, id)
            addNode({ id, kind: 'callable', path, name: nm, domain: domainOf(path), line: lineOf(sf, n), fingerprint: 'sha256:' + sha256(tokensOf(n, sf)) })
          }
        }
        ts.forEachChild(n, walk)
      })
    }
    // Pass 2: edges, each attributed to the nearest named callable (module code to `<module>`).
    for (const sf of files) {
      const path = repoPath(root, sf.fileName)
      const moduleId = `fn:${path}#<module>`
      const owner = (n) => {
        for (let p = n; p; p = p.parent) if (callableOfDecl.has(p)) return callableOfDecl.get(p)
        addNode({ id: moduleId, kind: 'callable', path, name: '<module>', domain: domainOf(path), line: 1 })
        return moduleId
      }
      const rowTablesOf = (type) => {
        const out = new Set()
        for (const t of type.isUnion() ? type.types : [type]) {
          const sym = t.aliasSymbol ?? t.getSymbol()
          if (!sym) continue
          for (const tb of rowTypes.get(checker.getFullyQualifiedName(sym)) ?? []) out.add(tb)
        }
        return [...out]
      }
      const tableOfChain = (expr) => {
        // db.<table>....method(...) : the first property of a LifeMirrorDB value.
        for (let e = expr; e; ) {
          if (ts.isPropertyAccessExpression(e)) {
            const objType = checker.getTypeAtLocation(e.expression)
            const sym = objType.getSymbol()
            if (sym && sym.getName() === 'LifeMirrorDB' && tables.has(e.name.text)) return e.name.text
            e = e.expression
          } else if (ts.isCallExpression(e)) e = e.expression
          else if (ts.isElementAccessExpression(e) || ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e)) e = e.expression
          else return null
        }
        return null
      }
      ts.forEachChild(sf, function walk(n) {
        const line = lineOf(sf, n)
        // Field reads and writes through a row type.
        if (ts.isPropertyAccessExpression(n) && !ts.isCallExpression(n.parent) || (ts.isPropertyAccessExpression(n) && ts.isCallExpression(n.parent) && n.parent.expression !== n)) {
          const tbs = rowTablesOf(checker.getNonNullableType(checker.getTypeAtLocation(n.expression)))
          for (const tb of tbs) if (tables.get(tb).fields.includes(n.name.text)) addEdge({ kind: isWriteTarget(n) ? 'writes' : 'reads', from: `field:${tb}.${n.name.text}`, to: owner(n), line })
        }
        if (ts.isObjectLiteralExpression(n)) {
          const ctx = checker.getContextualType(n)
          if (ctx) for (const tb of rowTablesOf(checker.getNonNullableType(ctx))) for (const p of n.properties) {
            const pn = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null
            if (pn && tables.get(tb).fields.includes(pn)) addEdge({ kind: 'writes', from: `field:${tb}.${pn}`, to: owner(n), line })
          }
        }
        // Record-level table operations, and key reads.
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
          const method = n.expression.name.text
          const tb = tableOfChain(n.expression.expression)
          if (tb && (READ_METHODS.has(method) || WRITE_METHODS.has(method))) {
            addEdge({ kind: WRITE_METHODS.has(method) ? 'writes-record' : 'reads-record', from: `table:${tb}`, to: owner(n), line })
            if (method === 'where' && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) for (const k of n.arguments[0].text.replace(/[[\]]/g, '').split('+')) addEdge({ kind: 'reads-key', from: `field:${tb}.${k}`, to: owner(n), line })
            if (method === 'get') addEdge({ kind: 'reads-key', from: `table:${tb}`, to: owner(n), line })
          }
        }
        // Configuration read.
        if (ts.isIdentifier(n) && !isDeclarationName(n)) {
          let sym = checker.getSymbolAtLocation(n)
          if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
          const cfg = sym && configSyms.get(sym)
          if (cfg) addEdge({ kind: 'reads-config', from: cfg, to: owner(n), line })
        }
        // Calls between callables.
        if (ts.isCallExpression(n)) {
          let sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression)
          if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
          const decl = sym?.valueDeclaration
          const target = decl && (callableOfDecl.get(decl) ?? (ts.isVariableDeclaration(decl) && decl.initializer ? callableOfDecl.get(decl.initializer) : undefined))
          if (target) {
            const from = owner(n)
            if (from !== target) {
              addEdge({ kind: 'calls', from, to: target, line })
              if (!callsOut.has(from)) callsOut.set(from, new Set())
              callsOut.get(from).add(target)
            }
          }
        }
        ts.forEachChild(n, walk)
      })
      // The generic Worker bodies: every callable that decodes a RecordRow's body.
      if (label === 'worker') for (const r of genericBodyReads(sf, checker, adapters, tables, callableOfDecl, path)) boundaryReads.push(r)
    }
  }

  // --- Boundaries: resolved reads become field edges; unresolved ones stay a boundary, with their callers above.
  const BOUNDARY = 'boundary:worker/src/turso.ts#RecordRow.body'
  addNode({ id: BOUNDARY, kind: 'boundary', path: 'worker/src/turso.ts', name: 'RecordRow.body', status: boundaryReads.some((r) => !r.store) ? 'unresolved' : 'resolved' })
  const callersOf = new Map()
  for (const [from, tos] of callsOut) for (const to of tos) callersOf.set(to, [...(callersOf.get(to) ?? []), from])
  const unresolvedBy = new Set()
  for (const r of boundaryReads) {
    if (r.store) {
      const known = tables.get(r.store)?.fields.includes(r.field)
      addEdge({ kind: 'reads', from: known ? `field:${r.store}.${r.field}` : `field:${r.store}.?${r.field}`, to: r.callable, line: r.line, provenance: `adapter:${r.adapter}` })
      if (!known) addNode({ id: `field:${r.store}.?${r.field}`, kind: 'field', table: r.store, field: r.field, status: 'not a field of the adapted row type' })
    } else {
      addEdge({ kind: 'reads-unresolved', from: BOUNDARY, to: r.callable, line: r.line, provenance: `unresolved:${r.field}` })
      unresolvedBy.add(r.callable)
    }
  }
  // Unresolved provenance passed up to callers, transitively.
  const upstream = new Map()
  const queue = [...unresolvedBy].map((c) => [c, c])
  while (queue.length) {
    const [c, origin] = queue.shift()
    for (const caller of callersOf.get(c) ?? []) {
      const set = upstream.get(caller) ?? new Set()
      if (set.has(origin)) continue
      set.add(origin)
      upstream.set(caller, set)
      queue.push([caller, origin])
    }
  }
  for (const [caller, origins] of upstream) for (const o of origins) addEdge({ kind: 'carries-unresolved', from: BOUNDARY, to: caller, line: 0, provenance: `via:${o}` })

  // --- Roles per callable, several allowed: from what it does, never from its path alone.
  const roles = new Map()
  for (const e of edges.values()) {
    const role = { reads: 'reader', 'reads-record': 'reader', 'reads-key': 'reader', writes: 'writer', 'writes-record': 'writer', 'reads-config': 'config-reader', 'reads-unresolved': 'boundary-reader', 'carries-unresolved': 'boundary-dependent' }[e.kind]
    if (role) roles.set(e.to, new Set([...(roles.get(e.to) ?? []), role]))
  }
  for (const n of nodes.values()) if (n.kind === 'callable') n.roles = [...(roles.get(n.id) ?? [])].sort()

  const out = {
    nodes: [...nodes.values()].sort(byKey((n) => n.id)),
    edges: [...edges.values()].map((e) => ({ ...e, lines: e.lines.sort((a, b) => a - b) })).sort(byKey((e) => `${e.kind}|${e.from}|${e.to}|${e.provenance ?? ''}`)),
  }
  out.boundaries = out.nodes.filter((n) => n.kind === 'boundary').map((b) => ({
    ...b,
    reads: out.edges.filter((e) => e.from === b.id && e.kind === 'reads-unresolved').map((e) => ({ by: e.to, field: e.provenance.slice('unresolved:'.length), lines: e.lines })),
    resolvedThrough: adapters.map((a) => a.id).sort(),
    callersCarrying: out.edges.filter((e) => e.from === b.id && e.kind === 'carries-unresolved').map((e) => e.to),
  }))
  return out
}

/**
 * The reads made on decoded generic bodies, followed inside each callable from the call that yields the rows
 * (`recordsOf(read, 'forecasts', …)`) through destructuring, `await`, `Promise.all`, array methods and their
 * callbacks, and the decoder (`obj(r.body)`), to each property read. With an adapter for that call the reads name
 * the store; without one they name only the field, unresolved.
 */
function genericBodyReads(sf, checker, adapters, tables, callableOfDecl, path) {
  const out = []
  const adapterFor = (call) => {
    const callee = call.expression
    const nm = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null
    return adapters.find((a) => a.function === nm && (!a.module || a.module === path)) ?? null
  }
  const isRowsCall = (call) => {
    // A call whose result is RecordRow[] (or a Promise of it), whatever its name.
    const t = checker.getTypeAtLocation(call)
    const s = checker.typeToString(t)
    return /^(Promise<)?RecordRow\[\]>?$/.test(s)
  }
  for (const [decl, callable] of callableOfDecl) {
    if (decl.getSourceFile() !== sf || !decl.body) continue
    const origin = new Map() // symbol -> {kind, store, adapter}
    const originOf = (e) => {
      if (!e) return null
      if (ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) return originOf(e.expression)
      if (ts.isIdentifier(e)) return origin.get(checker.getSymbolAtLocation(e)) ?? null
      if (ts.isCallExpression(e)) {
        const pc = e.expression
        if (ts.isPropertyAccessExpression(pc) && ts.isIdentifier(pc.expression) && pc.expression.text === 'Promise' && pc.name.text === 'all' && e.arguments[0] && ts.isArrayLiteralExpression(e.arguments[0])) return { kind: 'tuple', items: e.arguments[0].elements.map(originOf) }
        if (isRowsCall(e) && !ts.isPropertyAccessExpression(e.expression) || (isRowsCall(e) && ts.isPropertyAccessExpression(e.expression) && !ARRAY_PASS.has(e.expression.name.text) && e.expression.name.text !== 'map')) {
          const a = adapterFor(e)
          const lit = a && e.arguments[a.storeArg] && ts.isStringLiteralLike(e.arguments[a.storeArg]) ? e.arguments[a.storeArg].text : null
          return { kind: 'rows', store: lit, adapter: lit ? a.id : null }
        }
        const callee = e.expression
        if (ts.isIdentifier(callee) && callee.text === 'obj' && e.arguments[0] && ts.isPropertyAccessExpression(e.arguments[0]) && e.arguments[0].name.text === 'body') {
          const o = originOf(e.arguments[0].expression)
          if (o && o.kind === 'row') return { ...o, kind: 'body' }
        }
        if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'Promise' && callee.name.text === 'all' && e.arguments[0] && ts.isArrayLiteralExpression(e.arguments[0])) return { kind: 'tuple', items: e.arguments[0].elements.map(originOf) }
        if (ts.isPropertyAccessExpression(callee)) {
          const recv = originOf(callee.expression)
          if (recv && (recv.kind === 'rows' || recv.kind === 'bodies')) {
            if (ARRAY_PASS.has(callee.name.text)) return recv
            if (callee.name.text === 'map' && e.arguments[0] && (ts.isArrowFunction(e.arguments[0]) || ts.isFunctionExpression(e.arguments[0]))) {
              bindParams(e.arguments[0], recv)
              const body = e.arguments[0].body
              const r = ts.isBlock(body) ? null : originOf(body)
              if (r && r.kind === 'body') return { ...r, kind: 'bodies' }
              if (r && r.kind === 'row') return { ...r, kind: 'rows' }
            }
          }
        }
        return null
      }
      if (ts.isElementAccessExpression(e)) {
        const o = originOf(e.expression)
        if (o && o.kind === 'bodies') return { ...o, kind: 'body' }
        if (o && o.kind === 'rows') return { ...o, kind: 'row' }
      }
      return null
    }
    const bindParams = (fn, recv) => {
      const el = recv.kind === 'rows' ? 'row' : 'body'
      for (const p of fn.parameters.slice(0, 2)) if (ts.isIdentifier(p.name)) origin.set(checker.getSymbolAtLocation(p.name), { ...recv, kind: el })
    }
    // Fix point over declarations and callbacks: a later statement can bind what an earlier one reads.
    for (let pass = 0; pass < 4; pass++) {
      ts.forEachChild(decl.body, function bind(n) {
        if (ts.isVariableDeclaration(n) && n.initializer) {
          const o = originOf(n.initializer)
          if (o && ts.isIdentifier(n.name)) origin.set(checker.getSymbolAtLocation(n.name), o)
          if (o && o.kind === 'tuple' && ts.isArrayBindingPattern(n.name)) n.name.elements.forEach((el, i) => { if (ts.isBindingElement(el) && ts.isIdentifier(el.name) && o.items[i]) origin.set(checker.getSymbolAtLocation(el.name), o.items[i]) })
        }
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ARRAY_CB.has(n.expression.name.text)) {
          const recv = originOf(n.expression.expression)
          const cb = n.arguments[0]
          if (recv && (recv.kind === 'rows' || recv.kind === 'bodies') && cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) bindParams(cb, recv)
        }
        if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer)) {
          const recv = originOf(n.expression)
          const d = n.initializer.declarations[0]
          if (recv && (recv.kind === 'rows' || recv.kind === 'bodies') && ts.isIdentifier(d.name)) origin.set(checker.getSymbolAtLocation(d.name), { ...recv, kind: recv.kind === 'rows' ? 'row' : 'body' })
        }
        ts.forEachChild(n, bind)
      })
    }
    ts.forEachChild(decl.body, function reads(n) {
      if (ts.isPropertyAccessExpression(n)) {
        const o = originOf(n.expression)
        if (o && o.kind === 'body') out.push({ callable: callableOfDecl.get(decl), field: n.name.text, store: o.store, adapter: o.adapter, line: lineOf(sf, n) })
      }
      ts.forEachChild(n, reads)
    })
  }
  // A read inside a nested callable is attributed to the innermost named one; duplicates collapse in the edges.
  return out
}

function isCallableLike(n) {
  return ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isGetAccessorDeclaration(n) || ts.isConstructorDeclaration(n)
}

/** A stable name for a callable, or null for an anonymous callback (its reads belong to the callable around it). */
function callableName(n, parent, sf) {
  if (ts.isFunctionDeclaration(n)) return n.name ? n.name.text : null
  if (ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isConstructorDeclaration(n)) {
    const cls = n.parent && (ts.isClassDeclaration(n.parent) || ts.isClassExpression(n.parent)) && n.parent.name ? n.parent.name.text : objName(n.parent)
    const m = ts.isConstructorDeclaration(n) ? 'constructor' : n.name && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) ? n.name.text : null
    return cls && m ? `${cls}.${m}` : null
  }
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
  if (ts.isPropertyAssignment(parent) && (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name))) {
    const o = objName(parent.parent)
    return o ? `${o}.${parent.name.text}` : null
  }
  if (ts.isPropertyDeclaration(parent) && ts.isIdentifier(parent.name) && parent.parent.name) return `${parent.parent.name.text}.${parent.name.text}`
  return null
}

/** An object literal's name: its string `id` property (`[forecast-wide]`), or the variable it is assigned to, with the array around it. */
function objName(o) {
  if (!o || !ts.isObjectLiteralExpression(o)) return null
  const idp = o.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'id' && ts.isStringLiteralLike(p.initializer))
  let holder = o.parent
  while (holder && (ts.isArrayLiteralExpression(holder) || ts.isParenthesizedExpression(holder) || ts.isAsExpression(holder) || ts.isSatisfiesExpression?.(holder))) holder = holder.parent
  const base = holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name) ? holder.name.text : holder && ts.isPropertyAssignment(holder) ? objName(holder.parent) && `${objName(holder.parent)}.${holder.name.getText()}` : null
  if (idp) return `${base ?? '<list>'}[${idp.initializer.text}]`
  return base
}

function isConfigLiteral(e) {
  if (ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e)) return isConfigLiteral(e.expression)
  return ts.isNumericLiteral(e) || ts.isStringLiteralLike(e) || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword || (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand)) || ts.isObjectLiteralExpression(e) || ts.isArrayLiteralExpression(e) || (ts.isBinaryExpression(e) && /^[\d\s*+\-/().]+$/.test(e.getText()))
}

function isWriteTarget(n) {
  const p = n.parent
  return ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
}

function isDeclarationName(n) {
  const p = n.parent
  return (ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isParameter(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isBindingElement(p)) && p.name === n
}

function lineOf(sf, n) {
  return sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
}

/** A node's tokens, comments and whitespace left out: the same text in CRLF or LF, formatted any way, gives the same string. */
function tokensOf(node, sf) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, lf(sf.text.slice(node.getStart(sf), node.end)))
  const out = []
  for (let k = scanner.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = scanner.scan()) out.push(scanner.getTokenText())
  return out.join(' ')
}

/** Writes the derived files and their hashes. Returns the hash lines. */
export function writeDerived(out, dir) {
  mkdirSync(dir, { recursive: true })
  const lines = []
  for (const [name, value] of [['nodes.json', out.nodes], ['edges.json', out.edges], ['boundaries.json', out.boundaries]]) {
    const text = canonical(value)
    writeFileSync(join(dir, name), text)
    lines.push(`${sha256(text)}  ${name}`)
  }
  const all = lines.join('\n') + '\n'
  writeFileSync(join(dir, 'HASHES.txt'), all)
  return lines
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('intel/tools/extract.mjs')) {
  const arg = (k) => {
    const i = process.argv.indexOf(k)
    return i > 0 ? process.argv[i + 1] : null
  }
  const t0 = performance.now()
  const out = extract({ adaptersFile: arg('--adapters') ?? join(ROOT, 'intel/registry/adapters.json'), root: resolve(arg('--root') ?? ROOT) })
  const lines = writeDerived(out, resolve(arg('--out') ?? join(ROOT, 'intel/out/derived')))
  const ms = Math.round(performance.now() - t0)
  console.log(lines.join('\n'))
  console.log(`nodes ${out.nodes.length}, edges ${out.edges.length}, extraction ${ms} ms on ${process.platform} with TypeScript ${ts.version}`)
}
