// Made-up data for the screenshot in the README: node test/demo.mjs out.json
// Five weeks of work on one PC and some more on other devices, run through the real calculations.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from '../src/view.mjs'
import { charges } from '../src/share.mjs'
import { cleanConfig, LENGTH_MS } from '../src/policy.mjs'

let seed = 11
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const now = Date.now(), HOUR = 3600e3, STEP = 15 * 60e3
const WEEKLY = 13, FIVE = 1.8, FABLE = 6.5 // dollars at API prices per 1% of each limit
const CHATS = ['Refactor the billing module', 'Fix flaky integration tests', 'Migrate the data pipeline', 'Landing page copy', 'Write the API docs', 'Explore the new codebase', 'Tune slow queries', 'Release checklist']

const reset = new Date(now); reset.setHours(18, 0, 0, 0); reset.setDate(reset.getDate() + 2)
const events = [], samples = [], titles = Object.fromEntries(CHATS.map((t, i) => ['s' + i, t]))
const used = { five: 0, seven: 0, fable: 0 }
let id = 0, chat = 0, isMine = false, isTheirs = false
const resets = { seven: +reset - 5 * LENGTH_MS.seven_day, five: now - 3.2 * HOUR - 200 * LENGTH_MS.five_hour }
for (let t = resets.seven; t < now; t += STEP) {
  if (t >= resets.seven + LENGTH_MS.seven_day) { resets.seven += LENGTH_MS.seven_day; used.seven = used.fable = 0 }
  if (t >= resets.five + LENGTH_MS.five_hour) { resets.five = t; used.five = 0 }
  const hour = new Date(t).getHours(), isRecent = now - t < 3 * HOUR, isDay = isRecent || (hour >= 9 && hour < 23)
  if (random() < 0.12) isMine = isDay && random() < 0.42
  if (random() < 0.1) isTheirs = isDay && random() < 0.4
  if (isRecent) isMine = true
  if (random() < (isRecent ? 0.4 : 0.05)) chat = Math.floor(random() ** 1.6 * CHATS.length)
  const theirs = isTheirs ? random() * 0.75 : 0
  used.seven += theirs; used.five += theirs * WEEKLY / FIVE * 0.9; used.fable += theirs * 0.7
  if (isMine && used.seven < 97 && used.five < 95) {
    const isFable = chat === 5 || chat === 2
    for (let k = 0; k < (isRecent ? 24 : 6); k++) {
      const e = { kind: 'q', t: t + k * (isRecent ? 35e3 : 90e3), id: 'q' + ++id, model: isFable ? 'claude-fable-5-2' : 'claude-opus-5-6', sid: 's' + chat, in: 300, out: Math.round(900 + random() * 4000), read: Math.round(random() * 4e5), w5: 0, w1h: Math.round(random() * 3e4), fast: false }
      if (e.t >= now) break
      events.push(e)
      const value = charges([e], 'seven_day')[0].value
      used.seven += value / WEEKLY; used.five += value / FIVE
      if (isFable) used.fable += value / FABLE
    }
    if (random() < 0.5) events.push({ ...events.at(-1), kind: 'm', id: 'm' + ++id, model: '' })
  }
  samples.push({ t, five_hour: Math.min(100, used.five), seven_day: Math.min(100, used.seven), seven_day_fable: Math.min(100, used.fable), begins: { five_hour: resets.five, seven_day: resets.seven, seven_day_fable: resets.seven } })
}
const at = { time: now }
const reading = {
  time: now, asked: now,
  five_hour: { used: Math.round(used.five), resetsAt: resets.five + LENGTH_MS.five_hour, ...at },
  seven_day: { used: Math.round(used.seven), resetsAt: +reset, ...at },
  seven_day_fable: { used: Math.round(used.fable), resetsAt: +reset, ...at },
}
const config = cleanConfig({ on: true, five_hour: { on: true, limit: 80 }, seven_day: { on: true, limit: 90 }, seven_day_fable: { on: true, limit: 90 } })
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-pause-demo-'))
fs.writeFileSync(process.argv[2], JSON.stringify({ ...build({ data, config, reading, samples, events: events.sort((a, b) => a.t - b.t), titles, now }), connected: 3, isFresh: true }))
fs.rmSync(data, { recursive: true, force: true })
