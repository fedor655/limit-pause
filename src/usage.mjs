// What this PC spent. Reads the local Claude Code transcripts and counts requests and tokens.
// Conversation text is never stored or sent anywhere: only numbers, times, chat ids and chat titles are kept.
import fs from 'node:fs'
import path from 'node:path'

export const KEEP_DAYS = 35

// API prices in dollars per million tokens: input, 5-minute cache write, 1-hour cache write, cache read, output.
// Source: https://platform.claude.com/docs/en/about-claude/pricing (December 2026).
// The last rows are a guess for models released later: the newest price known for the family.
const PRICES = [
  [/(fable|mythos)-5-2(?!\d)/, [8, 10, 16, 0.2, 40]],
  [/(fable|mythos)-5-1(?!\d)/, [10, 12.5, 20, 0.25, 50]],
  [/(fable|mythos)-5(?!-\d(?!\d))/, [10, 12.5, 20, 1, 50]],
  [/opus-5-[56](?!\d)/, [4, 5, 8, 0.2, 20]],
  [/opus-(5(?!-\d(?!\d))|4-[5678])/, [5, 6.25, 10, 0.5, 25]],
  [/opus-4/, [15, 18.75, 30, 1.5, 75]],
  [/sonnet-5-[56](?!\d)/, [2, 2.5, 4, 0.1, 10]],
  [/sonnet-5(?!-\d(?!\d))/, [2, 2.5, 4, 0.2, 10]],
  [/sonnet-4/, [3, 3.75, 6, 0.3, 15]],
  [/haiku-4-5/, [1, 1.25, 2, 0.1, 5]],
  [/fable|mythos/, [8, 10, 16, 0.2, 40]],
  [/opus/, [4, 5, 8, 0.2, 20]],
  [/sonnet/, [2, 2.5, 4, 0.1, 10]],
]
// Haiku 5.5 costs more when the prompt is over 100,000 tokens.
const HAIKU = { small: [0.1, 0.125, 0.2, 0.01, 0.5], large: [0.5, 0.625, 1, 0.05, 2.5] }

export function price(model) {
  return PRICES.find(([re]) => re.test(model))?.[1] ?? (/haiku/.test(model) ? HAIKU : null)
}

export function cost(e) {
  let p = price(e.model)
  if (!p) return 0
  if (p === HAIKU) p = e.in + e.read + e.w5 + e.w1h > 100000 ? p.large : p.small
  const base = (e.in * p[0] + e.w5 * p[1] + e.w1h * p[2] + e.read * p[3] + e.out * p[4]) / 1e6
  return base * (e.fast ? 2 : 1)
}

const NEWLINE = 10
const ASSISTANT = Buffer.from('"type":"assistant"')
const USAGE = Buffer.from('"usage":{')
const USER = Buffer.from('"type":"user"')
const HUMAN = Buffer.from('"kind":"human"')
const TITLE = Buffer.from('"type":"custom-title"')
const TAIL = 64

const n = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

// One transcript line -> an event, or null. The cheap byte search comes first: most lines are irrelevant and long.
export function parseLine(line) {
  const isAnswer = line.includes(ASSISTANT) && line.includes(USAGE)
  const isPrompt = !isAnswer && line.includes(USER) && line.includes(HUMAN)
  const isTitle = !isAnswer && !isPrompt && line.length < 4096 && line.includes(TITLE)
  if (!isAnswer && !isPrompt && !isTitle) return null
  let o
  try { o = JSON.parse(line.toString('utf8')) } catch { return null }
  if (o.type === 'custom-title') return o.sessionId && o.customTitle ? { kind: 't', sid: o.sessionId, title: String(o.customTitle) } : null
  const t = Date.parse(o.timestamp)
  if (!Number.isFinite(t)) return null
  if (o.type === 'assistant') {
    const m = o.message, u = m?.usage
    if (!u || !m.id || !m.model || m.model === '<synthetic>') return null
    const created = n(u.cache_creation_input_tokens)
    const w1h = Math.min(created, n(u.cache_creation?.ephemeral_1h_input_tokens))
    return {
      kind: 'q', t, id: m.id, model: m.model, sid: o.sessionId ?? '',
      in: n(u.input_tokens), out: n(u.output_tokens), read: n(u.cache_read_input_tokens),
      w5: created - w1h, w1h, fast: u.speed === 'fast',
    }
  }
  if (o.type === 'user' && o.origin?.kind === 'human' && !o.isSidechain && !o.isMeta) {
    // A forked chat repeats old messages with the same time, so the time serves as the id.
    return { kind: 'm', t, id: 'm' + t, model: '', sid: o.sessionId ?? '', in: 0, out: 0, read: 0, w5: 0, w1h: 0, fast: false }
  }
  return null
}

export function encode(e) {
  return [e.kind, e.t, e.id, e.model, e.sid, e.in, e.out, e.read, e.w5, e.w1h, e.fast ? 1 : 0].join('\t')
}
export function decode(row) {
  const a = row.split('\t')
  if (a.length !== 11) return null
  const e = { kind: a[0], t: +a[1], id: a[2], model: a[3], sid: a[4], in: +a[5], out: +a[6], read: +a[7], w5: +a[8], w1h: +a[9], fast: a[10] === '1' }
  return Number.isFinite(e.t) && e.id ? e : null
}

function listTranscripts(root) {
  const out = []
  const walk = dir => {
    let list
    try { list = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const d of list) {
      const p = path.join(dir, d.name)
      if (d.isDirectory()) walk(p)
      else if (d.isFile() && d.name.endsWith('.jsonl')) out.push(p)
    }
  }
  walk(root)
  return out
}

// Reads a file from where we stopped. Returns the new position: the start of the last unfinished line.
function readFrom(file, from, onLine) {
  const fd = fs.openSync(file, 'r')
  try {
    const chunk = Buffer.allocUnsafe(8 << 20)
    let pos = from, rest = null
    for (;;) {
      const got = fs.readSync(fd, chunk, 0, chunk.length, pos)
      if (!got) break
      pos += got
      let buf = chunk.subarray(0, got)
      if (rest) buf = Buffer.concat([rest, buf])
      let start = 0, i
      while ((i = buf.indexOf(NEWLINE, start)) >= 0) {
        onLine(buf.subarray(start, i))
        start = i + 1
      }
      rest = start < buf.length ? Buffer.from(buf.subarray(start)) : null
    }
    return pos - (rest ? rest.length : 0)
  } finally { fs.closeSync(fd) }
}

// The bytes just before a position: if they changed, the file was rewritten and has to be read again.
function tailOf(file, off) {
  const size = Math.min(TAIL, off)
  if (!size) return ''
  const fd = fs.openSync(file, 'r')
  try {
    const b = Buffer.alloc(size)
    fs.readSync(fd, b, 0, size, off - size)
    return b.toString('base64')
  } finally { fs.closeSync(fd) }
}

export function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

// Brings the count up to date. Returns every event of the last KEEP_DAYS days, without repeats, and the chat titles.
export function update({ roots, dir, now = Date.now(), cachedOnly = false }) {
  fs.mkdirSync(dir, { recursive: true })
  const filesPath = path.join(dir, 'files.json'), eventsPath = path.join(dir, 'events.tsv'), titlesPath = path.join(dir, 'titles.json')
  const since = now - KEEP_DAYS * 86400e3
  const events = new Map()
  const put = e => {
    const had = events.get(e.id)
    // The same reply again: keep the record with the most output tokens.
    if (had && had.out >= e.out) return false
    events.set(e.id, had ? { ...e, t: Math.min(had.t, e.t) } : e)
    return true
  }
  let files = {}, titles = {}, stale = 0, rows = 0
  try {
    for (const row of fs.readFileSync(eventsPath, 'utf8').split('\n')) {
      if (!row) continue
      rows++
      const e = decode(row)
      if (!e || e.t < since || !put(e)) stale++
    }
    files = JSON.parse(fs.readFileSync(filesPath, 'utf8'))
    titles = JSON.parse(fs.readFileSync(titlesPath, 'utf8'))
  } catch { files = {}; titles = {} }
  const cached = () => ({ events: [...events.values()].sort((a, b) => a.t - b.t), titles })
  if (cachedOnly) return cached()

  const next = {}, fresh = []
  const list = []
  for (const root of roots) for (const p of listTranscripts(root)) {
    let s
    try { s = fs.statSync(p) } catch { continue }
    const had = files[p]
    if (had && had.off === s.size) { next[p] = had; continue }
    if (!had && s.mtimeMs < since) { next[p] = { off: s.size, old: true }; continue }
    list.push({ p, size: s.size, had })
  }
  for (const f of list) {
    let from = 0
    try {
      if (f.had && f.had.off <= f.size && (f.had.old || tailOf(f.p, f.had.off) === f.had.tail)) from = f.had.off
      const off = readFrom(f.p, from, line => {
        const e = parseLine(line)
        if (!e) return
        if (e.kind === 't') titles[e.sid] = e.title
        else if (e.t >= since && put(e)) fresh.push(events.get(e.id))
      })
      next[f.p] = { off, tail: tailOf(f.p, off) }
    } catch {
      if (f.had) next[f.p] = f.had // busy or deleted: try again next time
    }
  }

  // Events first, positions second: after a crash in between, lines are read twice and repeats are dropped by id.
  if (stale > 5000 && stale > rows / 5) writeAtomic(eventsPath, [...events.values()].map(encode).join('\n') + '\n')
  else if (fresh.length) fs.appendFileSync(eventsPath, fresh.map(encode).join('\n') + '\n')
  if (list.length || Object.keys(next).length !== Object.keys(files).length) {
    writeAtomic(titlesPath, JSON.stringify(titles))
    writeAtomic(filesPath, JSON.stringify(next))
  }
  return cached()
}

export function sum(events, from, to = Infinity) {
  const r = { requests: 0, messages: 0, in: 0, out: 0, read: 0, write: 0, cost: 0 }
  for (const e of events) {
    if (e.t < from || e.t >= to) continue
    if (e.kind === 'm') { r.messages++; continue }
    r.requests++
    r.in += e.in; r.out += e.out; r.read += e.read; r.write += e.w5 + e.w1h
    r.cost += cost(e)
  }
  return r
}

export function by(events, key, from, to = Infinity) {
  const groups = new Map()
  for (const e of events) {
    if (e.t < from || e.t >= to) continue
    const k = e[key]
    let g = groups.get(k)
    if (!g) groups.set(k, g = [])
    g.push(e)
  }
  return [...groups].map(([k, list]) => ({ key: k, ...sum(list, -Infinity) }))
}
