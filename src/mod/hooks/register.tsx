// The Limit Pause mod. It runs inside every Claude Code chat:
//  1) after a reply from the model it saves the limit percentages to a shared file;
//  2) now and then it asks the Claude app for its summary, the only place that reports the weekly Fable limit;
//  3) before the next request to the model it waits if usage has reached the chosen threshold;
//  4) every minute it reports that this chat is covered, and sees to it that the percentages do not get old.
// Chats that were open before the installation do not have the mod, guard.mjs covers them.
// The rules are in policy.mjs, settings and readings are in ~/.claude/limit-pause.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import { cleanConfig, cleanReading, decide, explain, isFable, mergeReading, mergeSummary, parseSummary, WINDOWS } from './policy.mjs'
import type { Reading } from './policy.mjs'

const hold = atom({ plugin: 'limit-pause', key: 'hold' } as const, null)

const TEXT: Record<string, { toast: string; band: string; button: string }> = {
  en: { toast: 'Chat paused: ', band: 'Limit Pause: ', button: 'Continue this chat' },
  ru: { toast: 'Чат на паузе: ', band: 'Пауза Claude: ', button: 'Продолжить этот чат' },
}

const CHECK_SECONDS = 10 // how often a waiting chat looks at the settings and limits again
const CHECK_SECONDS_LONG = 30 // the same after an hour of waiting
const MARKS_KEPT = 2000
const MARK_STEP: Record<string, number> = { five_hour: 4 } // the other windows are marked at every percent

const APP = 'ccd_session_mgmt' // the Claude app's own server, it has the usage summary
const ASK_AFTER_FABLE = 60_000 // at most once a minute for all chats together while Fable is working
const ASK_ON_PAUSE = 120_000 // no replies arrive during a pause, but the limit can be reset early
const ASK_USUALLY = 600_000
const BEAT = 60_000
const WANTED_FOR = 180_000 // the guard and the window touch the file "wanted" while they need fresh percentages
const RECENT_FOR = 26 * 3600_000 // readings kept for the charts of speed
const RECENT_STEP = 300_000

let skipUntil = 0 // "Continue this chat": the chat does not wait until this time
let waiting = 0 // how many requests of this chat are waiting now, the main one and subagents
let isShown = false // the pause is shown in the chat and marked in the waiting folder
let known: Record<string, string> | undefined // the percentages this chat has already seen
let latest: Reading | null = null // this chat's last reading: it is in memory before it is in the file
let files = 0
let canRename = true // old Claude Code versions cannot rename or remove files
let lastMark = ''
let askFrom = 0 // the app is not asked before this time
let wake: () => void = () => undefined
let woken = new Promise<void>(done => (wake = done))

function folder($: EngineInterface): string {
  return `${$.plugin.root.replace(/\\/g, '/').replace(/\/skills\/[^/]+\/?$/, '')}/limit-pause`
}

async function readJson($: EngineInterface, name: string): Promise<unknown> {
  try {
    return JSON.parse(await $.fs.read(`${folder($)}/${name}`))
  } catch {
    return null
  }
}

// Goes through a temporary file with a unique name, so nobody reads half a file and subagents do not collide.
// If renaming is impossible, writes in place. A failed write must neither break the chat nor lift the pause.
async function writeJson($: EngineInterface, name: string, value: unknown): Promise<void> {
  const target = `${folder($)}/${name}`
  const text = JSON.stringify(value)
  if (canRename) {
    const temp = `${target}.${(await $.session.id()).slice(0, 8)}-${(files += 1)}.tmp`
    try {
      await $.fs.write(temp, text)
      await $.fs.rename(temp, target)
      return
    } catch (error) {
      if (error instanceof TypeError) canRename = false
      else await $.fs.remove(temp).catch(() => undefined)
    }
  }
  try {
    await $.fs.write(target, text)
  } catch (error) {
    $.ui.log(`could not write ${name}: ${String(error)}`, { to: 'debug' })
  }
}

function toReading(limits: readonly SessionRateLimit[], now: number): Reading | null {
  const fresh: Record<string, unknown> & { time: number } = { time: now }
  for (const l of limits) {
    if (!WINDOWS.includes(l.kind)) continue
    const resetsAt = l.resetsAt === undefined ? NaN : Date.parse(l.resetsAt)
    fresh[l.kind] = { used: l.percentUsed, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, time: now }
  }
  const reading = cleanReading(fresh)
  return reading !== null && WINDOWS.some(w => reading[w]) ? reading : null
}

// The newest reading: from the shared file or from this chat's memory.
async function newest($: EngineInterface): Promise<Reading | null> {
  const shared = cleanReading(await readJson($, 'limits.json'))
  return latest === null ? shared : mergeReading(shared, latest)
}

async function save($: EngineInterface, reading: Reading): Promise<void> {
  await writeJson($, 'limits.json', mergeReading(cleanReading(await readJson($, 'limits.json')), reading))

  // Readings of the last day, one in five minutes: the window works out the speed from them.
  const recent = await readJson($, 'recent.json')
  const readings: number[][] = Array.isArray(recent) ? recent : []
  if (reading.time - (readings.at(-1)?.[0] ?? 0) >= RECENT_STEP) {
    const fresh = [reading.time, ...WINDOWS.map(w => reading[w]?.used ?? null)] as number[]
    await writeJson($, 'recent.json', [...readings.filter(r => Number(r[0]) > reading.time - RECENT_FOR), fresh])
  }

  // The history of percentages: the window uses it to tell this PC from other devices.
  // A mark is written only when some window has moved a noticeable step since its last mark.
  const steps = WINDOWS.map(w => (reading[w] ? `${Math.floor(reading[w].used / (MARK_STEP[w] ?? 1))}/${reading[w].resetsAt}` : ''))
  if (steps.join() === lastMark) return
  lastMark = steps.join()
  const old = await readJson($, 'marks.json')
  const marks: unknown[][] = Array.isArray(old) ? old : []
  const isKnown = WINDOWS.every((w, i) => {
    const last = marks.findLast(m => typeof m[1 + 2 * i] === 'number')
    return steps[i] === '' || (last && steps[i] === `${Math.floor(Number(last[1 + 2 * i]) / (MARK_STEP[w] ?? 1))}/${last[2 + 2 * i]}`)
  })
  if (isKnown) return
  const mark = [reading.time, ...WINDOWS.flatMap(w => [reading[w]?.used ?? null, reading[w]?.resetsAt ?? null])]
  await writeJson($, 'marks.json', [...marks, mark].slice(-MARKS_KEPT))
}

// The usage summary from the Claude app. The model is not involved and no usage is spent.
async function askApp($: EngineInterface, every: number): Promise<void> {
  const now = await $.clock.now()
  if (now < askFrom || now - ((await newest($))?.asked ?? 0) < every) return
  askFrom = now + 30_000
  let summary: Reading | null = null
  try {
    const { content } = await $.mcp.call(APP, 'get_usage', {})
    summary = parseSummary(content.map(block => ('text' in block ? String(block.text) : '')).join(''), await $.clock.now())
  } catch {
    askFrom = now + ASK_USUALLY // this chat is not in the app, there is nobody to ask
  }
  if (summary === null) return
  latest = mergeSummary(await newest($), summary)
  await save($, latest)
}

// Old percentages must not pass for fresh ones. They are saved only when a new reply brought them or when they
// changed since the last look, which is how a subagent sees the reply it was started from. A window that is over
// disappears from the list: that is not news about the other windows.
async function sync($: EngineInterface, hasAnswer: boolean): Promise<void> {
  const now = await $.clock.now()
  const { rateLimits } = await $.session.usage()
  const before = known
  known = Object.fromEntries(rateLimits.map(l => [l.kind, `${l.percentUsed}/${l.resetsAt}`]))
  const fresh = hasAnswer ? rateLimits : rateLimits.filter(l => before !== undefined && before[l.kind] !== known?.[l.kind])
  const reading = toReading(fresh, now)
  if (reading === null) return
  latest = mergeReading(latest, reading)
  await save($, reading)
}

async function clearPause($: EngineInterface): Promise<void> {
  if (!isShown || waiting > 0) return
  await update($, hold, () => null)
  isShown = false
  const mark = `waiting/${await $.session.id()}.json`
  try {
    await $.fs.remove(`${folder($)}/${mark}`)
  } catch {
    await writeJson($, mark, { time: 0 }) // the window treats such a mark as removed
  }
}

async function waitForLimits($: EngineInterface, model: string, signal: AbortSignal): Promise<void> {
  let config = cleanConfig(await readJson($, 'config.json'))
  if (!config.on) return

  const id = await $.session.id()
  const stopped = new Promise<void>(done => {
    if (signal.aborted) done()
    else signal.addEventListener('abort', () => done(), { once: true })
  })
  const startedAt = await $.clock.now()
  let shown = ''
  try {
    while (!signal.aborted) {
      const now = await $.clock.now()
      const decision = decide(config, await newest($), now, model)
      if (!decision.hold || now < skipUntil) return

      const lang = config.lang
      const text = explain(decision, now, lang)
      const until = decision.until ?? now
      if (text !== shown) {
        if (shown === '') waiting += 1
        if (!isShown) $.ui.toast(TEXT[lang]?.toast + text)
        shown = text
        isShown = true
        await update($, hold, () => ({ text, until, lang }))
      }
      await writeJson($, `waiting/${id}.json`, { time: now, text, until })

      // Wait in a tiny system process: that does not use up the time a hook is given.
      const longest = now - startedAt < 3600_000 ? CHECK_SECONDS : CHECK_SECONDS_LONG
      const seconds = Math.min(longest, Math.max(1, Math.ceil((until - now) / 1000)))
      const nap = $.process.run(['ping', '-n', String(seconds + 1), '127.0.0.1'], { timeoutMs: 60_000 })
      await Promise.race([nap, stopped, woken])
      if (signal.aborted) return // after Stop the chat cannot be reached any more, turn.complete cleans up
      await askApp($, ASK_ON_PAUSE)
      config = cleanConfig(await readJson($, 'config.json'))
    }
  } finally {
    if (shown !== '') waiting -= 1
    if (!signal.aborted) await clearPause($)
  }
}

async function report($: EngineInterface): Promise<number> {
  const now = await $.clock.now()
  await writeJson($, `chats/${await $.session.id()}.json`, { time: now })
  return now
}

// Even if nobody waits for percentages, the charts need a few readings an hour: other devices may be working.
async function beat($: EngineInterface): Promise<void> {
  const now = await report($)
  const wantedAt = await $.fs.stat(`${folder($)}/wanted`).then(s => s.mtimeMs, () => 0)
  await askApp($, now - wantedAt < WANTED_FOR ? ASK_ON_PAUSE : ASK_USUALLY)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await update($, hold, () => null)
    await report($)
    $.clock.every(BEAT, () => beat($))
    $.clock.after(5000, () => beat($)) // the app's server needs a moment to connect
    return next(e)
  })

  // Every request to the model, from the main chat and from subagents.
  on('turn.step', async function* ($, e, next) {
    await sync($, false)
    await waitForLimits($, e.model, next.signal)
    const response = yield* next(e)
    await sync($, response.stopReason !== null)
    $.clock.after(0, () => askApp($, isFable(e.model) ? ASK_AFTER_FABLE : ASK_USUALLY)) // without delaying the reply
    return response
  })

  // The turn is over or was stopped: remove the band and the mark if they are still there.
  on('turn.complete', async ($, e, next) => {
    await clearPause($)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const now = await read($, hold)
    if (now === null || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const t = TEXT[now.lang] ?? TEXT.en
    return (
      <Box gap="sm">
        <Text>{t?.band}{now.text}</Text>
        <Button
          key="continue"
          label={t?.button ?? ''}
          onPress={() => {
            skipUntil = now.until
            wake()
            woken = new Promise<void>(done => (wake = done))
          }}
        />
      </Box>
    )
  })
}
