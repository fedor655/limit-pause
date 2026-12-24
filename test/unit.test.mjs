// Fast checks of the rules, the counting and the estimates: node --test test/unit.test.mjs
process.env.TZ = 'UTC' // days start at local midnight, so the tests need a fixed time zone
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as P from '../src/policy.mjs'
import * as U from '../src/usage.mjs'
import * as S from '../src/share.mjs'
import * as V from '../src/view.mjs'
import * as G from '../src/settings.mjs'

const H = 3600e3, DAY = 24 * H, T = Date.parse('2026-12-23T08:00:00Z')
const ON = P.cleanConfig({ on: true, five_hour: { on: true, limit: 80 }, seven_day: { on: true, limit: 90 } })
const reading = (five, seven, at = T) => ({ time: at, five_hour: { used: five, resetsAt: T + 2 * H, time: at }, seven_day: { used: seven, resetsAt: T + 48 * H, time: at } })

// --- Pause rules ---

test('waits from the threshold on, not below it', () => {
  assert.equal(P.decide(ON, reading(79.9, 10), T).hold, false)
  assert.equal(P.decide(ON, reading(80, 10), T).hold, true)
  assert.equal(P.decide(ON, reading(10, 90), T).reasons[0].window, 'seven_day')
})
test('with both limits reached it waits for the later reset', () => {
  const d = P.decide(ON, reading(99, 99), T)
  assert.equal(d.reasons.length, 2)
  assert.equal(d.until, T + 48 * H)
})
test('goes on after the reset even without a new reading', () => {
  assert.equal(P.decide(ON, reading(100, 10), T + 2 * H - 1).hold, true)
  assert.equal(P.decide(ON, reading(100, 10), T + 2 * H).hold, false)
})
test('an old reading inside the window still holds the pause', () => {
  assert.equal(P.decide(ON, reading(85, 10, T - 3 * H), T).hold, true)
})
test('never waits without data or when switched off', () => {
  assert.equal(P.decide(ON, null, T).hold, false)
  assert.equal(P.decide(ON, P.cleanReading({ time: T }), T).hold, false)
  assert.equal(P.decide({ ...ON, on: false }, reading(100, 100), T).hold, false)
  assert.equal(P.decide(P.cleanConfig({ ...ON, five_hour: { on: false, limit: 1 } }), reading(100, 10), T).hold, false)
})
test('broken settings never turn the pause on', () => {
  for (const bad of [null, undefined, 'x', 5, [], {}, { on: 'yes' }, { on: 1 }]) assert.equal(P.cleanConfig(bad).on, false)
  assert.equal(P.cleanConfig({ on: true, five_hour: { limit: 900 } }).five_hour.limit, 100)
  assert.equal(P.cleanConfig({ on: true, five_hour: { limit: -4 } }).five_hour.limit, 1)
  assert.equal(P.cleanConfig({ on: true, five_hour: { limit: NaN } }).five_hour.limit, 80)
  assert.equal(P.cleanConfig({ lang: 'xx' }).lang, 'en')
})
test('the Fable limit only holds Fable chats', () => {
  const c = P.cleanConfig({ on: true, seven_day_fable: { on: true, limit: 60 } })
  const r = { ...reading(10, 10), seven_day_fable: { used: 72, resetsAt: T + 48 * H, time: T } }
  assert.equal(P.decide(c, r, T, 'claude-fable-5-2').hold, true)
  assert.equal(P.decide(c, r, T, 'claude-opus-5-6').hold, false)
  assert.equal(P.decide(c, r, T).hold, false)
  assert.equal(P.cleanConfig({ on: true }).seven_day_fable.limit, 95, 'settings saved before Fable was added get a default')
})
test('texts in both languages', () => {
  const c = P.cleanConfig({ on: true, five_hour: { on: true, limit: 80 }, seven_day_fable: { on: true, limit: 60 } })
  const fable = { time: T, seven_day_fable: { used: 72, resetsAt: T + 5 * DAY, time: T } }
  assert.equal(P.explain(P.decide(c, reading(85.25, 1), T), T), '5-hour usage is 85.3%, your threshold is 80%. Resuming at 10:00')
  assert.equal(P.explain(P.decide(c, fable, T, 'claude-fable-5-2'), T), 'weekly Fable usage is 72%, your threshold is 60%. Resuming Mon, Dec 28 at 08:00. Chats on other models keep working')
  assert.equal(P.explain(P.decide(c, reading(85.25, 1), T), T, 'ru'), 'расход за 5 часов 85,3%, порог 80%. Продолжу в 10:00')
  assert.equal(P.clock(T + DAY, T), 'tomorrow at 08:00')
})
test('the app summary: parsing, rounding, early reset', () => {
  const windows = (five, week, fable) => [
    { label: '5-hour limit', percentUsed: five, resetsAt: new Date(T + 2 * H).toISOString() },
    { label: 'Weekly · all models', percentUsed: week, resetsAt: new Date(T + 48 * H).toISOString() },
    { label: 'Weekly · Fable', percentUsed: fable, resetsAt: new Date(T + 48 * H).toISOString() },
  ]
  const text = (...a) => JSON.stringify({ plan: { status: 'ok', windows: windows(...a) } })
  const s = P.parseSummary(text(13, 88, 59), T)
  assert.deepEqual([s.five_hour.used, s.seven_day.used, s.seven_day_fable.used, s.asked], [13, 88, 59, T])
  for (const bad of ['', 'x', '{}', '{"plan":{"status":"unavailable"}}', '{"plan":{"status":"ok","windows":[]}}', '{"plan":{"status":"ok","windows":[{"label":"Weekly · all models","percentUsed":"a lot"}]}}']) assert.equal(P.parseSummary(bad, T), null, bad)
  const exact = reading(79.6, 50.2, T - 60e3)
  const near = P.mergeSummary(exact, P.parseSummary(text(80, 49, 5), T))
  assert.deepEqual([near.five_hour.used, near.seven_day.used, near.seven_day_fable.used], [79.6, 50.2, 5], 'rounding does not replace exact numbers')
  assert.equal(P.mergeSummary(reading(43, 50), P.parseSummary(text(44, 50, 5), T)).five_hour.used, 43, 'one percent apart is the same number rounded differently')
  assert.equal(P.mergeSummary(exact, P.parseSummary(text(84, 50, 5), T)).five_hour.used, 84, 'real growth is accepted')
  assert.equal(P.mergeSummary(exact, P.parseSummary(text(0, 0, 0), T)).seven_day.used, 0, 'an early reset is accepted')
})
test('merging readings keeps the latest value of each window', () => {
  const a = reading(50, 60, T), b = { time: T + 1000, five_hour: { used: 51, resetsAt: T + 2 * H, time: T + 1000 } }
  const m = P.mergeReading(a, b)
  assert.equal(m.five_hour.used, 51)
  assert.equal(m.seven_day.used, 60)
  assert.equal(P.mergeReading(P.mergeReading(null, b), a).five_hour.used, 51)
})

// --- Counting ---

const row = (id, t, out, extra = {}) => JSON.stringify({ type: 'assistant', sessionId: extra.sid ?? 's1', timestamp: new Date(t).toISOString(), message: { id, model: extra.model ?? 'claude-opus-5-6', usage: { input_tokens: 1000, output_tokens: out, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 100000, cache_creation: { ephemeral_1h_input_tokens: 60000, ephemeral_5m_input_tokens: 40000 } } } })
const prompt = (t, more = {}) => JSON.stringify({ type: 'user', sessionId: 's1', timestamp: new Date(t).toISOString(), origin: { kind: 'human' }, message: { role: 'user', content: 'text' }, ...more })

test('the cost of a request at official prices', () => {
  const e = U.parseLine(Buffer.from(row('a', T, 2000)))
  // 1,000 x 4 + 40,000 x 5 + 60,000 x 8 + 1,000,000 x 0.2 + 2,000 x 20, all per million
  assert.ok(Math.abs(U.cost(e) - (0.004 + 0.2 + 0.48 + 0.2 + 0.04)) < 1e-9)
  assert.equal(U.price('claude-opus-5-20260715')[0], 5)
  assert.equal(U.price('claude-fable-5-20260601')[0], 10)
  assert.equal(U.price('claude-fable-5-2')[0], 8)
  assert.equal(U.price('claude-opus-6-1')[0], 4, 'an unknown newer model gets the latest price of its family')
  assert.equal(U.price('something else'), null)
})
test('counting: repeats, appended data, an unfinished line, service lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage ')), root = path.join(dir, 'projects', 'ü папка'), stats = path.join(dir, 'stats')
  fs.mkdirSync(root, { recursive: true })
  const a = path.join(root, 'a.jsonl'), now = T + H
  fs.writeFileSync(a, [row('m1', T, 5), row('m1', T, 5), row('m1', T + 5, 9), prompt(T), prompt(T, { isMeta: true }), '{"type":"custom-title","customTitle":"My chat","sessionId":"s1"}', JSON.stringify({ type: 'assistant', timestamp: new Date(T).toISOString(), message: { id: 'x', model: '<synthetic>', usage: { input_tokens: 0 } } }), 'junk "type":"assistant" "usage":{', ''].join('\n'))
  const run = () => U.update({ roots: [path.join(dir, 'projects')], dir: stats, now })
  let r = run()
  assert.equal(r.events.filter(e => e.kind === 'q').length, 1)
  assert.equal(r.events.find(e => e.kind === 'q').out, 9)
  assert.equal(r.events.filter(e => e.kind === 'm').length, 1)
  assert.equal(r.titles.s1, 'My chat')
  const line = row('m2', T + 10, 7)
  fs.appendFileSync(a, line.slice(0, 50))
  assert.equal(run().events.length, 2, 'half a line is not counted')
  fs.appendFileSync(a, line.slice(50) + '\n')
  assert.equal(run().events.length, 3, 'the finished line is counted once')
  fs.writeFileSync(path.join(root, 'fork.jsonl'), [row('m1', T, 9, { sid: 's2' }), prompt(T, { sessionId: 's2' }), row('m3', T + 20, 1, { sid: 's2' }), ''].join('\n'))
  r = run()
  assert.equal(r.events.length, 4, 'a forked chat does not count old messages twice')
  assert.deepEqual(run().events, r.events, 'another pass changes nothing')
  fs.writeFileSync(a, [row('m9', T + 30, 3), row('m2', T + 10, 7), row('m1', T, 9), prompt(T), prompt(T + 40), ''].join('\n'))
  assert.equal(run().events.length, 6, 'a rewritten file is read again without repeats')
  fs.rmSync(path.join(stats, 'events.tsv'))
  assert.equal(run().events.length, 6, 'a lost count is rebuilt')
  fs.rmSync(dir, { recursive: true, force: true })
})

// --- This PC and other devices ---

const each = U.parseLine(Buffer.from(row('z', T, 2000)))
// Work in steps of 6 minutes. percentPrice: dollars per 1%. others: how many percent other devices spend in a step.
function work({ from, steps, model = 'claude-opus-5-6', perStep = 8, percentPrice, others = () => 0, w = 'five_hour', isExact = false }) {
  const events = [], samples = []
  let used = 0
  for (let i = 0; i <= steps; i++) {
    const t = from + i * 6 * 60e3
    samples.push({ t, [w]: isExact ? used : Math.floor(used) })
    for (let k = 0; k < perStep; k++) { const e = { ...each, model, id: `${model}${t}-${k}`, t: t + 1000 + k }; events.push(e); used += U.cost(e) / percentPrice }
    used += others(i)
  }
  return { events, samples, used }
}
const one = (c, w = 'five_hour') => [{ from: -Infinity, prices: { [w]: c } }]
const all = list => list.reduce((a, c) => a + c.percent, 0)
const near = (a, b, part, text) => assert.ok(Math.abs(a - b) <= b * part, `${text}: got ${a}, expected ${b}`)

test('other devices do not distort the price of a percent', () => {
  const from = Date.parse('2026-11-20T10:00:00Z')
  const a = work({ from, steps: 40, percentPrice: 2, others: i => (i >= 20 ? 3 : 0) })
  near(S.calibrate(a.events, a.samples, 'five_hour').prices['claude-opus-5-6'], 2, 0.12, 'price of a percent')
  assert.equal(S.percents(a.events, one({ prices: {}, any: null }), 'five_hour'), null, 'no calibration, no share')
})
test('readings that jump by one percent do not spoil the price of a percent', () => {
  const a = work({ from: Date.parse('2026-11-20T10:00:00Z'), steps: 40, percentPrice: 2, isExact: true })
  const jumpy = a.samples.map((s, i) => ({ ...s, five_hour: Math.max(0, Math.floor(s.five_hour) - (i % 3 === 2 ? 1 : 0)) }))
  near(S.calibrate(a.events, jumpy, 'five_hour').prices['claude-opus-5-6'], 2, 0.2, 'price of a percent')
  // An hour of idling with 43, 44, 43, 44 must not push the start of a stretch forward
  const from = a.samples.at(-1).t, idle = [44, 43, 44, 43].map((v, i) => ({ t: from + (i + 1) * 15 * 60e3, five_hour: v }))
  const before = [{ t: from, five_hour: 40 }], after = [{ t: from + 2 * H, five_hour: 50 }]
  const found = S.segments([{ t: from + 60e3, model: 'm', value: 20 }], [...before, ...idle, ...after], 'five_hour')
  assert.deepEqual(found.map(s => [s.from, s.growth]), [[from, 10]])
})
test('a new 5-hour window that is already above the old one is not taken for the old one', () => {
  const from = Date.parse('2026-11-20T10:00:00Z'), begin = from + 3 * H
  const a = work({ from, steps: 10, percentPrice: 2 }), b = work({ from: begin, steps: 25, percentPrice: 2 })
  const after = b.samples.filter(s => s.t >= begin + 1.9 * H), price = samples => S.calibrate([...a.events, ...b.events], samples, 'five_hour').prices['claude-opus-5-6']
  assert.ok(after[0].five_hour > a.samples.at(-1).five_hour)
  near(price([...a.samples, ...after.map(s => ({ ...s, begins: { five_hour: begin } }))]), 2, 0.12, 'the start of the window is known')
  near(price([...a.samples, ...after]), 2, 0.12, 'it is not known, so growth over a long gap does not count')
})
test('a promotion: a price measured before it still works during it', () => {
  const before = work({ from: Date.parse('2026-12-10T10:00:00Z'), steps: 40, percentPrice: 2 })
  const during = work({ from: Date.parse('2026-12-23T10:00:00Z'), steps: 10, percentPrice: 4 }) // the same money is half as many percent
  const c = S.calibrate(before.events, before.samples, 'five_hour')
  near(all(S.percents(during.events, one(c), 'five_hour')), during.used, 0.12, 'share during the promotion')
})
test('Fable is estimated through the weekly limit while direct readings are few', () => {
  const from = Date.parse('2026-11-20T10:00:00Z')
  const week = work({ from, steps: 60, percentPrice: 12, perStep: 40, w: 'seven_day' })
  const fable = work({ from: from + 10 * H, steps: 3, model: 'claude-fable-5-2', percentPrice: 6 }).events
  const c = S.calibrate([...week.events, ...fable], week.samples, 'seven_day_fable')
  near(c.prices['claude-fable-5-2'], 6, 0.12, 'half of the weekly price')
  near(all(S.percents([...week.events, ...fable], one(c, 'seven_day_fable'), 'seven_day_fable')), fable.reduce((a, e) => a + U.cost(e), 0) / 6, 0.12, 'only Fable requests count')
})
test('days add up to what the account reported, and other devices land on the right day', () => {
  const from = Date.parse('2026-11-20T18:00:00Z')
  const list = [{ t: from + H, percent: 7 }, { t: from + 2 * H, percent: 5 }]
  const samples = [{ t: from + 6 * H, seven_day: 12 }, { t: from + 30 * H, seven_day: 12 }, { t: from + 54 * H, seven_day: 32 }]
  const at = { samples, from, to: from + 7 * DAY, now: from + 61 * H, used: 32, usedAt: from + 60 * H }
  const w = S.weekHistory({ list, ...at })
  assert.equal(w.days.length, 8)
  assert.deepEqual(w.days.map(d => d.isFuture), [false, false, false, false, true, true, true, true])
  near(w.total, 32, 0.001, 'total'); near(w.local, 12, 0.001, 'this PC')
  near(w.days.reduce((a, d) => a + d.local + d.others, 0), 32, 0.001, 'sum of the days')
  near(w.days[0].local, 12, 0.001, 'this PC on the first day')
  assert.ok(w.days[0].others < 0.01 && w.days[1].others < 0.01, 'other devices were idle at first')
  near(w.days[2].others + w.days[3].others, 20, 0.001, 'other devices on days three and four')
  assert.equal(w.days[2].isRough, true, 'a day without readings is marked')
  assert.equal(w.lastAt, null)
  const later = S.weekHistory({ list: [...list, { t: from + 60.5 * H, percent: 9 }], ...at })
  near(later.local, 12, 0.001, 'spending after the last reading is not mixed into the old percentage')
})
test('a past week with a reset in the middle and no readings at the end', () => {
  const from = Date.parse('2026-11-20T18:00:00Z'), base = { from, to: from + 7 * DAY, now: from + 20 * DAY }
  const samples = [{ t: from + DAY, seven_day: 94 }, { t: from + DAY + H, seven_day: 0 }, { t: from + 3 * DAY, seven_day: 40 }]
  const w = S.weekHistory({ list: [{ t: from + 4 * DAY, percent: 3 }], samples, ...base })
  near(w.total, 137, 0.001, '94 before the reset, 40 after it and 3 local after the last reading')
  assert.equal(w.resets.length, 1)
  assert.equal(w.lastAt, from + 3 * DAY)
  assert.ok(w.days.every(d => !d.isFuture))
  assert.equal(S.weekHistory({ list: [], samples: [{ t: from + 5 * DAY, seven_day: 100 }], ...base }).lastAt, null, 'at 100% nothing more can be spent')
})
test('a bigger plan gets its own price, a one-time reset does not', () => {
  const planned = Date.parse('2026-11-30T11:00:00Z'), from = planned + 10 * H
  const w = 'seven_day', isExact = true
  const a = work({ from, steps: 60, percentPrice: 3, w, perStep: 4, isExact })
  const b = work({ from: from + 8 * H, steps: 60, percentPrice: 15, w, perStep: 40, isExact })
  const c = work({ from: from + 16 * H, steps: 60, percentPrice: 15, w, perStep: 40, isExact })
  const events = [...a.events, ...b.events, ...c.events], samples = [...a.samples, ...b.samples, ...c.samples]
  const parts = S.epochs(events, samples, planned + 21 * DAY)
  assert.equal(parts.length, 2)
  near(parts[0].prices.seven_day.any, 3, 0.2, 'old price'); near(parts[1].prices.seven_day.any, 15, 0.2, 'new price')
  const list = S.percents(events, parts, w)
  near(all(list.filter(x => x.t < from + 7 * H)), a.used, 0.25, 'share before the plan changed')
  near(all(list.filter(x => x.t > from + 15.9 * H)), c.used, 0.2, 'share after the one-time reset')
  assert.equal(S.epochs([], [{ t: planned - H, seven_day: 90 }, { t: planned + H, seven_day: 1 }], planned + 7 * DAY).length, 1, 'a planned reset is not a new part')
})
test('after an early reset the current share counts from it', () => {
  const from = T - 60 * H, list = [{ t: T - 30 * H, percent: 40 }, { t: T - 2 * H, percent: 3 }]
  const samples = [{ t: T - 40 * H, seven_day: 50 }, { t: T - 10 * H, seven_day: 88 }, { t: T - 5 * H, seven_day: 1 }, { t: T - 1 * H, seven_day: 4 }]
  assert.equal(S.localShare(list, samples, 'seven_day', from, T), 3)
  assert.equal(S.localShare(list, samples.slice(0, 2), 'seven_day', from, T), 43)
})

// --- Speed ---

const pace = (samples, more = {}) => S.pace({ list: [], samples, w: 'five_hour', anchor: T + DAY, now: samples.at(-1).t, ...more })
const every = (minutes, from, to, value, w = 'five_hour') => { const out = []; for (let t = from; t <= to; t += minutes * 60e3) out.push({ t, [w]: value((t - from) / H) }); return out }
const totals = p => p.bars.map(b => Math.round((b.local ?? 0) + b.others))

test('speed: an hour for the 5-hour limit, a day for the weekly ones', () => {
  const five = [{ t: T - 3 * H, five_hour: 10 }, { t: T - 90 * 60e3, five_hour: 20 }, { t: T - 30 * 60e3, five_hour: 32 }, { t: T, five_hour: 38 }]
  near(pace(five).speed, 12, 0.001, '26% an hour ago, 38% now')
  assert.equal(pace(five, { now: T + H }).speed, null, 'an hour without readings: the speed is unknown')
  const fresh = five.concat({ t: T + 10 * 60e3, five_hour: 37 })
  near(pace(fresh).speed, 10, 0.001, 'a percent less is rounding, not a reset')
  const early = ago => pace([{ t: T, five_hour: 6, begins: { five_hour: T - ago * 60e3 } }]).speed
  near(early(30), 12, 0.001, 'half an hour into the very first window')
  assert.equal(early(5), null, 'five minutes are too few')
  const week = [{ t: T - 30 * H, seven_day: 40 }, { t: T - 24 * H, seven_day: 44 }, { t: T - 2 * H, seven_day: 54 }, { t: T, seven_day: 56 }]
  near(pace(week, { w: 'seven_day' }).speed * 24, 12, 0.001, 'percent a day')
  assert.deepEqual(pace([{ t: T, seven_day: 5 }]), { size: H, bars: [], speed: null }, 'nothing is known about this limit')
})
test('speed charts: 24 hours or 14 days, with the change from the one before', () => {
  // 2% an hour, then 10% an hour for the last three hours, with a reset five hours ago
  const from = T - 40 * H, at = h => (h < 35 ? (h % 5) * 2 : h < 37 ? (h - 35) * 2 : 4 + (h - 37) * 10)
  const p = pace(every(5, from, T, at))
  assert.equal(p.bars.length, 24)
  assert.equal(p.bars.at(-1).to, T)
  assert.deepEqual(totals(p).slice(-6), [2, 2, 2, 10, 10, 10], 'resets do not show up as drops')
  assert.deepEqual(p.bars.map(b => Math.round(b.change) || 0).slice(-6), [0, 0, 0, 8, 0, 0])
  assert.ok(p.bars.every(b => b.change !== null && !b.isRough))
  const days = pace(every(60, T - 16 * DAY, T, h => h / 24 * 5, 'seven_day'), { w: 'seven_day' })
  assert.deepEqual(totals(days), Array(14).fill(5))
  const short = pace(every(10, T - 3.5 * H, T, h => h * 4))
  assert.deepEqual(totals(short), [4, 4, 4], 'only hours that were fully seen')
  assert.deepEqual(short.bars.map(b => b.change === null), [true, false, false])
})
test('speed charts: this PC and other devices', () => {
  const samples = every(5, T - 5 * H, T, h => h * 10), list = [{ t: T - 2.5 * H, percent: 4 }, { t: T - 1.5 * H, percent: 25 }]
  assert.deepEqual(pace(samples, { list }).bars.slice(-3).map(b => [Math.round(b.local), Math.round(b.others)]), [[4, 6], [10, 0], [0, 10]], 'an estimate never exceeds what the account reported')
  assert.equal(pace(samples, { list: null }).bars[0].local, null, 'no calibration, no split')
  // Six hours without readings: this PC's requests stay where they were, the rest is spread evenly and marked
  const gap = pace([{ t: T - 7 * H, five_hour: 0 }, { t: T - 6 * H, five_hour: 0 }, { t: T, five_hour: 32 }], { list: [{ t: T - 90 * 60e3, percent: 20 }] })
  assert.deepEqual(gap.bars.map(b => [Math.round(b.local), Math.round(b.others)]), [[0, 0], [0, 2], [0, 2], [0, 2], [0, 2], [20, 2], [0, 2]])
  assert.deepEqual(gap.bars.map(b => b.isRough), [false, true, true, true, true, true, true])
})
test('speed charts: the end of a window that nobody saw', () => {
  // The app was closed for 6 hours. The 5-hour limit was reset meanwhile, but the weekly one shows what was spent.
  const both = every(15, T - 20 * H, T - 6 * H, h => (h % 5) * 7).map(s => ({ ...s, seven_day: Math.round((s.t - T + 20 * H) / H) }))
  near(S.perWeekly(both), 7, 0.1, 'the 5-hour percent in one weekly percent')
  const begins = { five_hour: T - H }, seen = [...both, { t: T, five_hour: 7, seven_day: both.at(-1).seven_day + 7, begins }]
  const p = pace(seen)
  assert.equal(totals(p).at(-1), 7, 'the new window starts from zero, an hour ago')
  near(totals(p).slice(-6, -1).reduce((a, n) => a + n, 0), 35, 0.08, 'seven weekly percent, less one for rounding and what was seen')
  assert.ok(p.bars.slice(-6, -1).every(b => b.isRough))
  const quiet = pace([...both, { t: T, five_hour: 7, seven_day: both.at(-1).seven_day + 1, begins }])
  assert.deepEqual(totals(quiet).slice(-6), [0, 0, 0, 0, 0, 7], 'one weekly percent may be rounding, nothing is invented')
  assert.equal(S.perWeekly(both.slice(0, 8)), 0, 'too few readings to compare the limits')
  // The weekly limit: a planned reset during a long gap
  const week = [{ t: T - 5 * DAY, seven_day: 98 }, { t: T, seven_day: 9 }]
  assert.deepEqual(totals(pace(week, { w: 'seven_day', anchor: T + 4 * DAY })), [0, 0, 3, 3, 3])
})

// --- The guard hook in settings.json ---

test('the guard is added and removed without touching anything else', () => {
  const guard = 'C:\\Users\\me\\.claude\\limit-pause\\guard.mjs'
  const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }
  for (const old of [{}, { model: 'opus' }, { hooks: {} }, { hooks: { PostToolBatch: [mine], Stop: [mine] }, env: { A: '1' } }]) {
    const added = G.add(old, guard, 'node.exe')
    assert.equal(added.hooks.UserPromptSubmit.length, 1)
    assert.deepEqual(added.hooks.PostToolBatch.at(-1).hooks[0].args, [guard])
    assert.deepEqual(G.add(added, guard, 'node.exe'), added, 'adding twice changes nothing')
    assert.deepEqual(G.remove(added, guard.toUpperCase()), Object.keys(old.hooks ?? {}).length ? old : (({ hooks, ...rest }) => rest)(old), 'back to what it was')
  }
  assert.deepEqual(G.remove({ hooks: { Stop: [mine] } }, guard), { hooks: { Stop: [mine] } })
})
test('settings.json: formatting is kept, a broken file is left alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings ')), file = path.join(dir, 'settings.json'), backup = path.join(dir, 'backup.json'), guard = path.join(dir, 'guard.mjs')
  const text = '{\n    "model": "opus",\n    "hooks": {\n        "Stop": []\n    }\n}\n'
  fs.writeFileSync(file, text)
  G.change('add', file, guard, backup)
  assert.match(fs.readFileSync(file, 'utf8'), /^\{\n    "model"[^]*guard\.mjs[^]*\}\n$/)
  assert.equal(fs.readFileSync(backup, 'utf8'), text)
  G.change('remove', file, guard)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(text))
  fs.writeFileSync(file, '{ "model": oops')
  assert.throws(() => G.change('add', file, guard, backup))
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "model": oops')
  fs.rmSync(file); G.change('remove', file, guard); assert.equal(fs.existsSync(file), false)
  G.change('add', file, guard); assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PostToolBatch.length, 1)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['backup.json', 'settings.json'], 'no leftovers')
  fs.rmSync(dir, { recursive: true, force: true })
})

// --- What the window gets ---

test('readings saved at the same moment are joined, and all learn when their window started', () => {
  const start = T - 3 * H, r = { time: T, five_hour: { used: 33, resetsAt: start + 5 * H, time: T }, seven_day: { used: 50, resetsAt: null, time: T - H } }
  const samples = [{ t: T - 4 * H, five_hour: 80 }, { t: T - 2 * H, five_hour: 10 }, { t: T - H, five_hour: 20, seven_day: null, begins: {} }]
  assert.deepEqual(V.complete(samples, r), [
    { t: T - 4 * H, begins: {}, five_hour: 80 },
    { t: T - 2 * H, begins: { five_hour: start }, five_hour: 10 },
    { t: T - H, begins: { five_hour: start }, five_hour: 20, seven_day: 50 },
    { t: T, begins: { five_hour: start }, five_hour: 33 },
  ])
  assert.deepEqual(samples[0], { t: T - 4 * H, five_hour: 80 }, 'the originals are left alone')
})
test('what other devices spent does not vanish when two files save the same moment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same ')), reset = T + 5 * DAY, line = (t, n) => [t, 1, T + H, n, reset, null, null]
  fs.writeFileSync(path.join(dir, 'marks.json'), JSON.stringify([line(T - 20 * H, 10), line(T - 2 * H, 30)]))
  fs.writeFileSync(path.join(dir, 'recent.json'), JSON.stringify([[T - 2 * H, 1, 30, null]]))
  const samples = V.readSamples(dir, []), r = { time: T, asked: 0, seven_day: { used: 30, resetsAt: reset, time: T } }
  const list = every(6, T - 20 * H, T - 19 * H, () => 0).map((s, i) => ({ ...each, id: 'x' + i, t: s.t }))
  const v = V.build({ data: dir, config: ON, reading: r, samples: [...samples, ...every(30, T - 15 * DAY, T - 14 * DAY, h => h, 'seven_day')], events: [...list.map(e => ({ ...e, t: e.t - 14 * DAY, id: e.id + 'b' })), ...list], titles: {}, now: T })
  const week = v.weeks.at(-1)
  near(week.days.reduce((a, d) => a + d.local + d.others, 0), 30, 0.001, 'the days add up to what the account reported')
  assert.ok(week.days.reduce((a, d) => a + d.others, 0) > 15)
  fs.rmSync(dir, { recursive: true, force: true })
})
test('only chats that reported lately count as connected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chats '))
  assert.equal(V.countConnected(dir, T), 0)
  fs.mkdirSync(path.join(dir, 'chats'))
  for (const [n, ago] of [['a', 30e3], ['b', 100e3], ['c', 10 * 60e3]]) fs.writeFileSync(path.join(dir, 'chats', n + '.json'), JSON.stringify({ time: T - ago }))
  assert.equal(V.countConnected(dir, T), 2)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('finished weeks are archived and shown when the transcripts are gone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive ')), file = path.join(dir, 'weeks.json')
  const done = { from: T - 60 * DAY, to: T - 53 * DAY, isNow: false, total: 50, days: [] }, current = { from: T, isNow: true }
  V.saveArchive(file, {}, [done, current])
  const archive = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(Object.values(archive), [done], 'the current week is not archived')
  const v = V.build({ data: dir, config: ON, reading: reading(6, 87), samples: [], events: [], titles: {}, archive, now: T })
  assert.equal(v.weeks[0].total, 50)
  fs.rmSync(dir, { recursive: true, force: true })
})
test('nothing is invented without data, and closed chats are not shown as waiting', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'view ')), now = T
  fs.mkdirSync(path.join(dir, 'waiting'))
  fs.writeFileSync(path.join(dir, 'waiting', 's1.json'), JSON.stringify({ time: now - 5000, text: 'waiting', until: now + H }))
  fs.writeFileSync(path.join(dir, 'waiting', 's2.json'), JSON.stringify({ time: now - 10 * 60e3, text: 'old', until: now + H }))
  const e = U.parseLine(Buffer.from(row('a', T - H, 2000)))
  const v = V.build({ data: dir, config: ON, reading: reading(6, 87), samples: [], events: [e], titles: { s1: 'Chat 1' }, now })
  assert.deepEqual(v.waiting.map(w => w.title), ['Chat 1'])
  assert.equal(v.limits.five_hour.local, null, 'no calibration, no share')
  assert.deepEqual(v.limits.five_hour.bars.map(b => b.stats.requests), [0, 0, 1], 'each bar knows what this PC did in that hour')
  assert.equal(v.limits.seven_day_fable.known, false)
  assert.equal(v.limits.seven_day_fable.isAbsent, false, 'the app was not asked yet, Fable may still turn up')
  assert.deepEqual(Object.keys(v.periods).sort(), ['five_hour', 'month', 'seven_day', 'today'])
  assert.equal(v.periods.five_hour.requests, 1)
  assert.equal(V.build({ data: dir, config: ON, reading: { ...reading(6, 87), asked: T }, samples: [], events: [], titles: {}, now }).limits.seven_day_fable.isAbsent, true, 'the plan has no Fable limit')
  assert.equal(V.build({ data: dir, config: ON, reading: null, samples: [], events: [], titles: {}, now }).limits.five_hour.known, false)
  fs.rmSync(dir, { recursive: true, force: true })
})
test('cleaning up only removes old leftovers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep ')), old = new Date(Date.now() - 2 * H)
  for (const n of ['config.json', 'old.tmp', 'new.tmp']) fs.writeFileSync(path.join(dir, n), '')
  for (const n of ['config.json', 'old.tmp']) fs.utimesSync(path.join(dir, n), old, old)
  V.sweep(dir, Date.now())
  assert.deepEqual(fs.readdirSync(dir).sort(), ['config.json', 'new.tmp'])
  fs.rmSync(dir, { recursive: true, force: true })
})
