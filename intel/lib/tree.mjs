// Scratch trees for the Intelligence Registry's tools (S1): a tree extracted from git at a commit, changed only by
// invented changes, under intel/out (never tracked). Package resolution walks up to the worktree's node_modules; the
// Worker's own packages are linked in, since its tsconfig names @cloudflare/workers-types.

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const TREE_PATHS = ['src', 'worker/src', 'worker/tsconfig.json', 'worker/wrangler.toml', 'tsconfig.json', 'package.json']

export function git(root, args, input) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, input })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr.toString('utf8').trim()}`)
  return r.stdout
}

/** Every occurrence of `find` in `text`. */
const count = (text, find) => text.split(find).length - 1

/**
 * Invented changes, applied in order. Kinds: replace (exact text, once), write (a whole file), remove (a file),
 * add-move (src/catalogue.json), edit-card (a field of a card in src/library.json).
 */
export function applyChanges(dir, changes) {
  for (const c of changes) {
    const p = c.path ? join(dir, c.path) : null
    if (c.kind === 'replace') {
      const text = readFileSync(p, 'utf8')
      const n = count(text, c.find)
      if (n !== 1) throw new Error(`change to ${c.path}: the text occurs ${n} times, not once`)
      writeFileSync(p, text.replace(c.find, () => c.replace))
    } else if (c.kind === 'write') {
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, c.content)
    } else if (c.kind === 'remove') {
      if (!existsSync(p)) throw new Error(`change: no file ${c.path} to remove`)
      rmSync(p)
    } else if (c.kind === 'add-move') {
      const f = join(dir, 'src/catalogue.json')
      const data = JSON.parse(readFileSync(f, 'utf8'))
      if (data.moves.some((m) => m.id === c.move.id)) throw new Error(`move ${c.move.id} already exists`)
      data.moves.push(c.move)
      writeFileSync(f, JSON.stringify(data, null, 2) + '\n')
    } else if (c.kind === 'edit-card') {
      const f = join(dir, 'src/library.json')
      const cards = JSON.parse(readFileSync(f, 'utf8'))
      const card = cards.find((x) => x.id === c.id)
      if (!card) throw new Error(`no card ${c.id}`)
      card[c.field] = c.value
      writeFileSync(f, JSON.stringify(cards, null, 2) + '\n')
    } else throw new Error(`unknown change ${c.kind}`)
  }
}

/** Links the worktree's Worker packages into a scratch tree (a junction on Windows, a symlink elsewhere). */
function linkWorkerModules(root, dir) {
  const target = join(root, 'worker', 'node_modules')
  const link = join(dir, 'worker', 'node_modules')
  if (existsSync(target) && existsSync(join(dir, 'worker')) && !existsSync(link)) symlinkSync(target, link, 'junction')
}

/** Extracts `paths` at a full commit SHA into `dir`, then applies the changes. Relative tar paths: GNU tar reads "D:" as a host. */
export function materialize(root, commit, dir, changes = [], paths = TREE_PATHS) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('a full commit SHA is required')
  removeTree(dir)
  mkdirSync(dir, { recursive: true })
  const have = paths.filter((p) => git(root, ['ls-tree', '--name-only', commit, '--', p]).toString('utf8').trim())
  const name = `${dir.split(/[\\/]/).pop()}.tar`
  const tar = join(dir, '..', name)
  git(root, ['archive', '--format=tar', '-o', tar, commit, ...have])
  const r = spawnSync('tar', ['-xf', `../${name}`], { cwd: dir, encoding: 'utf8' })
  rmSync(tar, { force: true })
  if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`)
  applyChanges(dir, changes)
  linkWorkerModules(root, dir)
  return dir
}

/** Copies the working tree's own `paths` (as they stand, uncommitted edits included) into `dir`. */
export function copyWorking(root, dir, paths = TREE_PATHS) {
  removeTree(dir)
  mkdirSync(dir, { recursive: true })
  for (const p of paths) if (existsSync(join(root, p))) cpSync(join(root, p), join(dir, p), { recursive: true, filter: (s) => !/[\\/]node_modules([\\/]|$)/.test(s) })
  linkWorkerModules(root, dir)
  return dir
}

/** Removes a scratch tree, its link first, so the removal never walks into the linked packages. */
export function removeTree(dir) {
  const link = join(dir, 'worker', 'node_modules')
  if (existsSync(link)) rmSync(link, { force: true, recursive: false })
  rmSync(dir, { recursive: true, force: true })
}
