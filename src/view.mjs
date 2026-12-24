// Prepares everything the window shows: settings, limits, waiting chats, what this PC spent and past weeks.
// Prints one JSON per line: first what is already counted, then fresh data after reading the transcripts.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanConfig, cleanReading, LENGTH_MS, WINDOWS, windowState } from './policy.mjs'
import { by, KEEP_DAYS, sum, update, writeAtomic } from './usage.mjs'
import { epochs, localShare, pace, percents, weekHistory } from './share.mjs'

const DAY = 86400e3, WEEK = LENGTH_MS.seven_day
const WEEKS_SHOWN = 12
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) } catch { return null } }

// Percentages over time: the mod's marks and recent readings, and the history kept by the Claude app itself.
export function readSamples(data, appDirs) {
  const out = []
  for (const m of readJson(path.join(data, 'marks.json')) ?? []) {
    if (!Array.isArray(m)) continue
    const s = { t: m[0], begins: {} }
    WINDOWS.forEach((w, i) => { s[w] = m[1 + 2 * i]; if (typeof m[2 + 2 * i] === 'number') s.begins[w] = m[2 + 2 * i] - LENGTH_MS[w] })
    out.push(s)
  }
  for (const r of readJson(path.join(data, 'recent.json')) ?? []) {
    if (Array.isArray(r)) out.push({ t: r[0], five_hour: r[1], seven_day: r[2], seven_day_fable: r[3] })
  }
  for (const dir of appDirs) {
    const list = readJson(path.join(dir, 'plan-usage-history.json'))?.samples
    if (!Array.isArray(list) || !list.length) continue
    const org = list.at(-1).org
    for (const s of list) if (s.org === org) out.push({ t: s.t, five_hour: s.u?.fh, seven_day: s.u?.sd })
  }
  return out.filter(s => Number.isFinite(s.t)).sort((a, b) => a.t - b.t)
}

// Adds the latest reading and joins what was saved at the same moment. Only that reading and the marks know when
// a window started, so the others learn it from them.
export function complete(samples, reading) {
  const latest = WINDOWS.filter(w => reading?.[w]).map(w => {
    const { used, resetsAt, time } = reading[w]
    return { t: time, [w]: used, begins: resetsAt ? { [w]: resetsAt - LENGTH_MS[w] } : {} }
  })
  const out = []
  for (const s of [...samples, ...latest].sort((a, b) => a.t - b.t)) {
    if (out.at(-1)?.t !== s.t) out.push({ t: s.t, begins: {} })
    Object.assign(out.at(-1).begins, s.begins)
    for (const w of WINDOWS) if (typeof s[w] === 'number') out.at(-1)[w] = s[w]
  }
  for (const w of WINDOWS) {
    const begins = [...new Set(out.map(s => s.begins[w]).filter(Number.isFinite))].sort((a, b) => a - b)
    for (const s of out) {
      const begin = begins.findLast(b => b <= s.t)
      if (begin !== undefined && s.t < begin + LENGTH_MS[w]) s.begins[w] ??= begin
    }
  }
  return out
}

export function readWaiting(data, titles, now) {
  const dir = path.join(data, 'waiting')
  let names = []
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')) } catch {}
  const out = []
  for (const n of names) {
    const w = readJson(path.join(dir, n))
    // A waiting chat refreshes its mark every 10 to 30 seconds. An old mark means the chat was closed.
    if (w && now - w.time < 90e3) out.push({ title: titles[n.slice(0, -5)] ?? null, text: w.text, until: w.until })
  }
  return out
}

// Chats that have the mod report every minute. They supply the percentages for everyone.
export function countConnected(data, now) {
  const dir = path.join(data, 'chats')
  let names = []
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')) } catch {}
  return names.filter(n => now - (readJson(path.join(dir, n))?.time ?? 0) < 180e3).length
}

// What this PC spent in a period: numbers and the most expensive chats. Events are sorted by time.
function summary(events, titles, from, to = Infinity) {
  const first = t => { let a = 0, b = events.length; while (a < b) { const m = (a + b) >> 1; if (events[m].t < t) a = m + 1; else b = m } return a }
  const part = events.slice(first(from), first(to))
  const chats = new Map()
  for (const c of by(part, 'sid', from, to)) {
    const title = titles[c.key] ?? null
    const had = chats.get(title)
    if (had) { had.cost += c.cost; had.requests += c.requests; had.messages += c.messages }
    else chats.set(title, { title, cost: c.cost, requests: c.requests, messages: c.messages })
  }
  return { ...sum(part, from, to), chats: [...chats.values()].filter(c => c.requests).sort((a, b) => b.cost - a.cost).slice(0, 6) }
}

export function build({ data, config, reading, samples: saved, events, titles, archive = {}, now }) {
  const samples = complete(saved, reading)
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0)
  const periods = { today: { from: +midnight }, month: { from: now - 30 * DAY } }

  // The next weekly reset. Past weeks are counted back from it.
  let anchor = reading?.seven_day?.resetsAt ?? null
  while (anchor && anchor <= now) anchor += WEEK
  const parts = anchor ? epochs(events, samples, anchor) : null

  const limits = {}
  for (const w of WINDOWS) {
    const s = windowState(reading, w, now)
    const from = (s.resetsAt ?? now) - LENGTH_MS[w]
    if (w !== 'seven_day_fable') periods[w] = { from }
    const list = parts && percents(events, parts, w)
    const local = list && s.known && s.resetsAt ? Math.min(localShare(list, samples, w, from, s.time), s.used) : null
    limits[w] = { known: s.known, used: s.used, resetsAt: s.resetsAt, time: s.time ?? null, local, ...pace({ list, samples, w, anchor, now }) }
    for (const b of limits[w].bars) b.stats = summary(events, titles, b.from, b.to)
  }
  // The app was asked and did not mention Fable: this plan has no separate Fable limit.
  limits.seven_day_fable.isAbsent = !reading?.seven_day_fable && (reading?.asked ?? 0) > 0
  for (const p of Object.values(periods)) Object.assign(p, summary(events, titles, p.from))

  // Weeks that are still fully counted are worked out again. Older ones come from the archive.
  const weeks = { ...archive }
  const list = parts && percents(events, parts, 'seven_day')
  for (let from = anchor - WEEK; list && from >= now - KEEP_DAYS * DAY; from -= WEEK) {
    const to = from + WEEK, isNow = to > now
    if (!isNow && !samples.some(s => typeof s.seven_day === 'number' && s.t > from && s.t <= to)) continue
    const week = weekHistory({ list, samples, from, to, now, used: isNow ? limits.seven_day.used : null, usedAt: limits.seven_day.time })
    for (const d of week.days) if (!d.isFuture) d.stats = summary(events, titles, d.from, d.to)
    weeks[from] = { ...week, isNow, stats: summary(events, titles, from, to) }
  }
  return { now, config, connected: countConnected(data, now), limits, periods, weeks: Object.values(weeks).sort((a, b) => a.from - b.from), waiting: readWaiting(data, titles, now) }
}

export function appFolders() {
  const out = []
  const root = path.join(process.env.LOCALAPPDATA ?? '', 'Claude-Data')
  try { for (const n of fs.readdirSync(root)) out.push(path.join(root, n)) } catch {}
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'Claude'))
  return out.filter(d => fs.existsSync(path.join(d, 'plan-usage-history.json')) || fs.existsSync(path.join(d, 'local-agent-mode-sessions')))
}

// A chat can be closed in the middle of a pause or a write. This removes what it left behind.
export function sweep(data, now) {
  for (const dir of [data, path.join(data, 'waiting'), path.join(data, 'chats')]) {
    let names = []
    try { names = fs.readdirSync(dir) } catch {}
    for (const n of names) {
      const isLeft = n.endsWith('.tmp') || (dir !== data && n.endsWith('.json'))
      const f = path.join(dir, n)
      try { if (isLeft && now - fs.statSync(f).mtimeMs > 3600e3) fs.unlinkSync(f) } catch {}
    }
  }
}

// Finished weeks are kept forever: transcripts and the app's history are deleted over time.
export function saveArchive(file, old, weeks) {
  const next = JSON.stringify(Object.fromEntries(weeks.filter(w => !w.isNow).map(w => [w.from, w])))
  if (next !== JSON.stringify(old)) writeAtomic(file, next)
}

export function main(args) {
  const data = args.find(a => !a.startsWith('--')) ?? path.dirname(fileURLToPath(import.meta.url))
  const claude = path.dirname(data), apps = appFolders(), file = path.join(data, 'stats', 'weeks.json')
  const roots = [path.join(claude, 'projects'), ...apps.map(a => path.join(a, 'local-agent-mode-sessions'))]
  const print = cachedOnly => {
    const now = Date.now()
    try { fs.writeFileSync(path.join(data, 'wanted'), '') } catch {} // asks chats with the mod for fresh percentages
    const { events, titles } = update({ roots, dir: path.join(data, 'stats'), now, cachedOnly })
    const config = cleanConfig(readJson(path.join(data, 'config.json')))
    const reading = cleanReading(readJson(path.join(data, 'limits.json')))
    const archive = readJson(file) ?? {}
    const view = build({ data, config, reading, samples: readSamples(data, apps), events, titles, archive, now })
    if (!cachedOnly) saveArchive(file, archive, view.weeks)
    process.stdout.write(JSON.stringify({ ...view, weeks: view.weeks.slice(-WEEKS_SHOWN), isFresh: !cachedOnly }) + '\n')
  }
  if (!args.includes('--fresh')) { sweep(data, Date.now()); print(true) }
  print(false)
}
