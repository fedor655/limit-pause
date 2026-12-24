// Adds the guard hook to Claude Code's settings.json or removes it. Everything else in the file stays as it is.
//   node settings.mjs add|remove <settings.json> <guard.mjs> [backup file]
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const EVENTS = ['UserPromptSubmit', 'PostToolBatch'] // before the first request of a turn and before every next one
const WEEK = 604800

const isGuard = (hook, guard) => hook?.type === 'command' && Array.isArray(hook.args) && String(hook.args[0]).toLowerCase() === guard.toLowerCase()

export function remove(settings, guard) {
  const hooks = settings.hooks
  if (!hooks || typeof hooks !== 'object') return settings
  const next = {}
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) { next[event] = groups; continue }
    const kept = groups.map(g => (Array.isArray(g?.hooks) && g.hooks.some(h => isGuard(h, guard)) ? { ...g, hooks: g.hooks.filter(h => !isGuard(h, guard)) } : g)).filter((g, i) => g === groups[i] || g.hooks.length)
    if (kept.length || !groups.length) next[event] = kept
  }
  const { hooks: _, ...rest } = settings
  return Object.keys(next).length || !Object.keys(hooks).length ? { ...settings, hooks: next } : rest
}

export function add(settings, guard, node) {
  const clean = remove(settings, guard), hooks = { ...clean.hooks }
  for (const event of EVENTS) hooks[event] = [...(hooks[event] ?? []), { hooks: [{ type: 'command', command: node, args: [guard], timeout: WEEK, statusMessage: 'Limit Pause' }] }]
  return { ...clean, hooks }
}

export function change(action, file, guard, backup) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  if (text === null && action === 'remove') return
  const old = JSON.parse((text ?? '{}').replace(/^\uFEFF/, '') || '{}')
  const next = action === 'add' ? add(old, guard, process.execPath) : remove(old, guard)
  if (JSON.stringify(next) === JSON.stringify(old)) return
  if (text !== null && backup) fs.writeFileSync(backup, text)
  const indent = text?.match(/\n([ \t]+)"/)?.[1] ?? '  ', temp = `${file}.limit-pause.tmp`
  fs.writeFileSync(temp, JSON.stringify(next, null, indent) + (text?.endsWith('\n') ?? true ? '\n' : ''))
  if (text !== null && fs.readFileSync(file, 'utf8') !== text) { fs.unlinkSync(temp); throw Error('settings.json changed in the meantime, run this again') }
  fs.renameSync(temp, file)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [, , action, file, guard, backup] = process.argv
  change(action, file, guard, backup)
}
