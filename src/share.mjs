// How much of the account's limits this PC used, and how much other devices did. This is an estimate.
// Anthropic only reports the total for the account, and the transcripts only know what this PC spent.
// So we find stretches where the percentage grew and see how much local spending went into 1%.
// Other devices can only make that number smaller, which is why the largest values are closest to the truth.
import { applies, LENGTH_MS } from './policy.mjs'
import { cost } from './usage.mjs'

// Promotions during which usage counts less towards the limits.
// Dec 21, 2026 11am PT to Jan 3, 2027 4pm PT, half: https://support.claude.com/en/articles/19096155-holiday-2026-usage-promotion
const PROMOS = [{ from: Date.parse('2026-12-21T19:00:00Z'), to: Date.parse('2027-01-04T00:00:00Z'), weight: 0.5 }]
const weight = t => PROMOS.find(p => t >= p.from && t < p.to)?.weight ?? 1

// The Fable limit is half of the weekly one: https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan
const FABLE_PART = 0.5

const HOUR = 3600e3, WEEK = LENGTH_MS.seven_day
const MIN_GROWTH = { five_hour: 8, seven_day: 3, seven_day_fable: 3 } // anything smaller is too coarse after rounding
const MAIN_SHARE = 0.75 // a stretch belongs to a model that made at least this part of its cost
const ENOUGH = 4 // with this many stretches we trust direct Fable readings over the ones derived from the weekly limit
const MANY = 10 // with this many stretches the very largest value is treated as an outlier
const RESET = 2 // a drop bigger than this is a reset, not rounding

// What each request weighs for a limit: its API price, corrected for promotions.
export function charges(events, w) {
  const out = []
  for (const e of events) if (e.kind === 'q' && applies(w, e.model)) out.push({ t: e.t, model: e.model, value: cost(e) * weight(e.t) })
  return out
}

export function segments(list, samples, w) {
  const out = []
  let start = null, i = 0
  for (const s of samples) {
    const v = s[w]
    if (typeof v !== 'number') continue
    if (!start || v < start.v - RESET || s.t - start.t > LENGTH_MS[w]) { start = { t: s.t, v }; continue }
    if (v - start.v < MIN_GROWTH[w]) continue
    while (i < list.length && list[i].t < start.t) i++
    const models = {}
    let total = 0
    for (; i < list.length && list[i].t < s.t; i++) { total += list[i].value; models[list[i].model] = (models[list[i].model] ?? 0) + list[i].value }
    if (total > 0) {
      const [model, most] = Object.entries(models).sort((a, b) => b[1] - a[1])[0]
      out.push({ from: start.t, to: s.t, growth: v - start.v, model: most / total >= MAIN_SHARE ? model : null, perPercent: total / (v - start.v) })
    }
    start = { t: s.t, v }
  }
  return out
}

// What 1% of a limit costs, per model, because models weigh differently.
export function calibrate(events, samples, w) {
  const found = segments(charges(events, w), samples, w).filter(s => s.model)
  const prices = {}
  let any = null, last = 0
  for (const model of new Set(found.map(s => s.model))) {
    const own = found.filter(s => s.model === model)
    const top = own.map(s => s.perPercent).sort((a, b) => b - a)
    prices[model] = top[top.length >= MANY ? 1 : 0]
    if (own.at(-1).to > last) { last = own.at(-1).to; any = prices[model] }
  }
  if (w !== 'seven_day_fable') return { prices, any }

  // Direct Fable readings are rare at first, so lean on the weekly limit: Fable spends both it and its own half.
  const week = calibrate(events, samples, 'seven_day')
  if (!week.any) return { prices, any }
  const models = new Set(events.filter(e => e.kind === 'q' && applies(w, e.model)).map(e => e.model))
  for (const model of models) {
    const derived = (week.prices[model] ?? week.any) * FABLE_PART
    const isMeasured = found.filter(s => s.model === model).length >= ENOUGH
    prices[model] = isMeasured ? prices[model] : Math.max(derived, prices[model] ?? 0)
  }
  return { prices, any: any ?? week.any * FABLE_PART }
}

// Resets off schedule: the plan changed, or a one-time reset was used.
function breaks(samples, anchor) {
  const out = []
  let prev = null
  for (const s of samples) {
    const v = s.seven_day
    if (typeof v !== 'number') continue
    if (prev && v < prev.v - RESET) {
      const planned = anchor - Math.ceil((anchor - s.t) / WEEK) * WEEK
      if (planned <= prev.t) out.push(s.t)
    }
    prev = { t: s.t, v }
  }
  return out
}

// Splits the history into parts with a different limit size. A part counts as new only if 1% became 1.5 times
// more expensive: other devices can make a percent look cheaper, but never more expensive.
const REAL_CHANGE = 1.5
export function epochs(events, samples, anchor) {
  const cuts = breaks(samples, anchor)
  const parts = [-Infinity, ...cuts].map((from, i) => ({ from, samples: samples.filter(s => s.t >= from && s.t < (cuts[i] ?? Infinity)) }))
  const out = [parts[0]]
  for (const part of parts.slice(1)) {
    const last = out.at(-1)
    const before = calibrate(events, last.samples, 'seven_day').any, after = calibrate(events, part.samples, 'seven_day').any
    if (before && after && after > before * REAL_CHANGE) out.push(part)
    else last.samples = [...last.samples, ...part.samples]
  }
  for (const e of out) e.prices = Object.fromEntries(['five_hour', 'seven_day', 'seven_day_fable'].map(w => [w, calibrate(events, e.samples, w)]))
  return out
}

// How many percent of a limit each local request took. Without any calibration -> null.
export function percents(events, parts, w) {
  if (!parts.some(p => p.prices[w].any)) return null
  const fallback = parts.findLast(p => p.prices[w].any).prices[w]
  return charges(events, w).map(c => {
    const own = parts.findLast(p => c.t >= p.from).prices[w], use = own.any ? own : fallback
    return { t: c.t, percent: c.value / (use.prices[c.model] ?? use.any) }
  })
}

const total = (list, from, to) => list.reduce((a, c) => (c.t >= from && c.t < to ? a + c.percent : a), 0)

// When counting of the current window starts: at its beginning, or at the last drop if the limit was reset early.
function countedFrom(samples, w, from, to) {
  let start = from, prev = null
  for (const s of samples) {
    if (typeof s[w] !== 'number' || s.t < from || s.t > to) continue
    if (prev && s[w] < prev.v - RESET) start = prev.t
    prev = { t: s.t, v: s[w] }
  }
  return start
}

// This PC's share of the current window.
export const localShare = (list, samples, w, from, to) => total(list, countedFrom(samples, w, from, to), to + 1)

// How fast a limit is being spent, in percent per hour: the 5-hour limit over the last hour, weekly ones over the last day.
const SPAN = { five_hour: HOUR, seven_day: 24 * HOUR, seven_day_fable: 24 * HOUR }
const STALE = { five_hour: HOUR / 3, seven_day: 6 * HOUR, seven_day_fable: 6 * HOUR }
export function speed(samples, w, from, now, used, usedAt) {
  if (now - usedAt > STALE[w]) return null
  const start = countedFrom(samples, w, from, usedAt), begin = Math.max(start, usedAt - SPAN[w])
  if (usedAt - begin < HOUR / 6) return null // too early to tell
  const points = [{ t: start, v: 0 }]
  for (const s of samples) if (typeof s[w] === 'number' && s.t > start && s.t < usedAt && s[w] >= points.at(-1).v) points.push({ t: s.t, v: s[w] })
  points.push({ t: usedAt, v: Math.max(used, points.at(-1).v) })
  const i = points.findIndex(p => p.t >= begin), b = points[i], a = points[i - 1] ?? b
  const before = b.t > a.t ? a.v + (b.v - a.v) * (begin - a.t) / (b.t - a.t) : b.v
  return (points.at(-1).v - before) / ((usedAt - begin) / HOUR)
}

// How a weekly limit was spent day by day: this PC and other devices, in percent of the limit.
// used and usedAt: the latest reading, for the current week only. What others spent after it is unknown, so we stop there.
export function weekHistory({ list, samples, from, to, now, used = null, usedAt = null }) {
  const end = used === null ? Math.min(to, now) : Math.max(from, Math.min(usedAt ?? from, now)), own = list.filter(c => c.t >= from && c.t < end)
  const steps = [], resets = []
  let prev = { t: from, v: 0 }
  const add = (t, v) => {
    if (v < prev.v - RESET) { resets.push(t); steps.push({ from: prev.t, to: t, growth: v }) }
    else if (v >= prev.v) steps.push({ from: prev.t, to: t, growth: v - prev.v })
    else return // rounding
    prev = { t, v }
  }
  for (const s of samples) if (typeof s.seven_day === 'number' && s.t > from && s.t <= end) add(s.t, s.seven_day)
  if (used !== null && end > prev.t) add(end, used)
  const lastAt = prev.t
  // After the last reading of a past week only local spending is known.
  if (end > prev.t) steps.push({ from: prev.t, to: end, growth: Math.min(total(own, prev.t, end), Math.max(0, 100 - prev.v)) })

  const days = []
  for (const d = new Date(from); +d < to; ) {
    const begin = +d
    d.setHours(24, 0, 0, 0)
    days.push({ from: begin, to: Math.min(+d, to), local: total(own, begin, +d), others: 0, unsure: 0 })
  }
  // Growth that local spending does not explain is spread evenly over the time between two readings.
  for (const s of steps) {
    const rest = s.growth - total(own, s.from, s.to)
    for (const day of days) {
      const part = rest * Math.max(0, Math.min(day.to, s.to) - Math.max(day.from, s.from)) / (s.to - s.from)
      day.others += part
      if (s.to - s.from > 18 * HOUR) day.unsure += Math.max(0, part)
    }
  }
  // Errors can push a day below zero, so the sum is scaled back to what the account reported.
  const all = steps.reduce((a, s) => a + s.growth, 0)
  const local = days.reduce((a, d) => a + d.local, 0), mine = Math.min(local, all)
  const others = days.reduce((a, d) => a + Math.max(0, d.others), 0)
  return {
    from, to, total: all, local: mine, resets,
    lastAt: now > to && prev.v < 97 && to - lastAt > 12 * HOUR ? lastAt : null, // what others spent later is unknown
    days: days.map(d => {
      const theirs = others ? Math.max(0, d.others) * (all - mine) / others : 0
      return { from: d.from, to: d.to, isFuture: d.from > now, local: local ? d.local * mine / local : 0, others: theirs, isRough: theirs >= 1 && d.unsure > d.others / 2 }
    }),
  }
}
