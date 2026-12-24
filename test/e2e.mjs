// End-to-end checks of the mod: the real claude.exe, a separate settings folder, and a stand-in API instead of the network.
// Your own chats, settings and usage are not touched. Windows only.
//   node test/e2e.mjs                    all scenarios, two at a time to save memory
//   node test/e2e.mjs stop fable         only these
//   SOAK_MIN=25 node test/e2e.mjs soak   one long pause, not part of the default run
// CLAUDE_EXE: which claude.exe to test. E2E_DIR: where to keep the temporary folders.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { change } from '../src/settings.mjs'

const here = path.dirname(fileURLToPath(import.meta.url)), src = path.join(here, '..', 'src')
const base = path.join(process.env.E2E_DIR ?? os.tmpdir(), 'limit-pause-e2e')

// fs.cpSync crashes Node 22 on Windows when a path has non-ASCII characters, so files are copied by hand.
function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true })
  for (const d of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, d.name), b = path.join(to, d.name)
    if (d.isDirectory()) copyDir(a, b)
    else fs.writeFileSync(b, fs.readFileSync(a))
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }

// The copy inside the Claude desktop app, or claude.exe from PATH.
function findExe() {
  const root = path.join(process.env.LOCALAPPDATA ?? '', 'Claude-Data'), all = []
  const walk = (dir, depth) => {
    let list = []
    try { list = fs.readdirSync(dir, { withFileTypes: true }) } catch {}
    for (const d of list) {
      const p = path.join(dir, d.name)
      if (d.isDirectory() && depth > 0 && (depth < 4 || d.name.startsWith('claude')) && (depth !== 3 || d.name === 'claude-code')) walk(p, depth - 1)
      else if (d.name === 'claude.exe') all.push(p)
    }
  }
  walk(root, 4)
  if (all.length) return all.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
  try { return execFileSync('where', ['claude.exe'], { encoding: 'utf8' }).split(/\r?\n/)[0] } catch { throw Error('claude.exe was not found, set CLAUDE_EXE') }
}
const EXE = process.env.CLAUDE_EXE ?? findExe()
let nextPort = 8790 + (process.pid % 500)

async function session({ name, api, config, limits, rawLimits, isLate = false, model = 'claude-opus-5-6', hasApp = false }) {
  const dir = path.join(base, name + '-' + process.pid)
  fs.rmSync(dir, { recursive: true, force: true })
  const cfg = path.join(dir, 'cfg'), data = path.join(cfg, 'limit-pause'), work = path.join(dir, 'work')
  for (const d of [path.join(data, 'waiting'), work]) fs.mkdirSync(d, { recursive: true })
  const installMod = () => {
    const to = path.join(cfg, 'skills', 'limit-pause'), mod = path.join(to, 'hooks', 'register.tsx')
    copyDir(path.join(src, 'mod'), to)
    fs.writeFileSync(path.join(to, 'hooks', 'policy.mjs'), fs.readFileSync(path.join(src, 'policy.mjs')))
    // Only for the tests: write down how much of its own time the hook has left, to measure what waiting costs.
    fs.writeFileSync(mod, fs.readFileSync(mod, 'utf8')
      .replace('waitForLimits($, e.model, next.signal)', 'waitForLimits($, e.model, next.signal, next.budget)')
      .replace('signal: AbortSignal): Promise<void> {', 'signal: AbortSignal, budget?: any): Promise<void> {')
      .replace('{ time: now, text, until })', '{ time: now, text, until, budget: budget?.remainingMs })'))
  }
  const installGuard = () => {
    for (const f of ['guard.mjs', 'policy.mjs']) fs.writeFileSync(path.join(data, f), fs.readFileSync(path.join(src, f)))
    change('add', path.join(cfg, 'settings.json'), path.join(data, 'guard.mjs'))
  }
  fs.writeFileSync(path.join(cfg, 'settings.json'), '{}')
  if (!isLate) installMod()
  if (config) fs.writeFileSync(path.join(data, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config))
  if (limits) fs.writeFileSync(path.join(data, 'limits.json'), JSON.stringify(limits))
  if (rawLimits) fs.writeFileSync(path.join(data, 'limits.json'), rawLimits)

  const stateFile = path.join(dir, 'api.json'), logFile = path.join(dir, 'api.log'), port = nextPort++
  fs.writeFileSync(stateFile, JSON.stringify(api))
  fs.writeFileSync(logFile, '')
  const mock = spawn(process.execPath, [path.join(here, 'mock-api.mjs'), String(port), stateFile, logFile], { stdio: 'ignore' })
  const env = {}
  for (const k of ['PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH', 'ProgramFiles']) if (process.env[k]) env[k] = process.env[k]
  Object.assign(env, { CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CODE_OAUTH_TOKEN: 'test-token-for-local-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' })
  const debug = path.join(dir, 'debug.txt')
  const child = spawn(EXE, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--setting-sources=user,project,local', '--permission-mode=bypassPermissions', '--allow-dangerously-skip-permissions', '--model', model, '--debug-file', debug], { cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'] })
  const send = x => child.stdin.write(JSON.stringify(x) + '\n')

  // Plays the Claude desktop app: its ccd_session_mgmt server answers get_usage with a summary of the limits.
  const asked = []
  const answer = m => {
    if (m.method === 'initialize') return { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ccd_session_mgmt', version: '1' } }
    if (m.method === 'tools/list') return { tools: [{ name: 'get_usage', description: 'usage', inputSchema: { type: 'object', properties: {} } }] }
    if (m.method !== 'tools/call') return {}
    const a = readJson(stateFile), iso = s => new Date(s * 1000).toISOString()
    asked.push(m.params.name)
    const windows = [
      { label: '5-hour limit', percentUsed: Math.round(a.appFive ?? a.five), resetsAt: iso(a.fiveReset) },
      { label: 'Weekly · all models', percentUsed: Math.round(a.seven), resetsAt: iso(a.sevenReset) },
      { label: 'Weekly · Fable', percentUsed: a.fable ?? 10, resetsAt: iso(a.sevenReset) },
    ]
    return { content: [{ type: 'text', text: JSON.stringify({ plan: { status: 'ok', plan: 'Max', windows } }) }] }
  }
  const out = []
  let buf = ''
  child.stdout.on('data', d => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      let x
      try { x = JSON.parse(buf.slice(0, i)) } catch { continue }
      out.push(x)
      if (x.type !== 'control_request' || x.request?.subtype !== 'mcp_message') continue
      const m = x.request.message
      send({ type: 'control_response', response: { subtype: 'success', request_id: x.request_id, response: { mcp_response: { jsonrpc: '2.0', id: m.id ?? 0, result: answer(m) } } } })
    }
  })
  if (hasApp) send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize', sdkMcpServers: ['ccd_session_mgmt'] } })

  const until = async (fn, ms, what) => { for (const end = Date.now() + ms; ; await sleep(150)) { const v = fn(); if (v) return v; if (Date.now() > end) throw Error('timed out waiting for ' + what) } }
  const marks = () => fs.readdirSync(path.join(data, 'waiting')).filter(f => f.endsWith('.json')).map(f => readJson(path.join(data, 'waiting', f))).filter(m => m?.time)
  const answers = () => out.filter(x => x.type === 'result')
  return {
    debug, asked, installMod, installGuard, send, until, marks, answers,
    requests: () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)).filter(x => x.request && x.tools > 0),
    say: text => { send({ type: 'user', message: { role: 'user', content: text } }); return Date.now() },
    reply: (n = 1, ms = 40000) => until(() => answers().length >= n, ms, 'a reply'),
    paused: (ms = 40000) => until(() => marks()[0], ms, 'the pause'),
    json: n => readJson(path.join(data, n)),
    write: (n, v) => fs.writeFileSync(path.join(data, n), JSON.stringify(v)),
    set: c => { fs.writeFileSync(path.join(data, 'config.tmp'), JSON.stringify(c)); fs.renameSync(path.join(data, 'config.tmp'), path.join(data, 'config.json')) },
    close: async () => { child.kill(); mock.kill(); await sleep(400) },
  }
}

const sec = ms => Math.floor(ms / 1000), secs = ms => (ms / 1000).toFixed(1) + ' s'
const now = Date.now()
const API = { five: 42.5, seven: 61, fiveReset: sec(now + 3 * 3600e3), sevenReset: sec(now + 4 * 86400e3), tools: 0 }
const ON = { on: true, five_hour: { on: true, limit: 80 }, seven_day: { on: true, limit: 95 }, seven_day_fable: { on: true, limit: 60 } }
const HOUR_LEFT = used => ({ time: Date.now(), five_hour: { used, resetsAt: Date.now() + 3600e3 } })
const ok = (cond, text) => { if (!cond) throw Error(text) }

const scenarios = {
  off: ['switched off: answers right away and saves exact percentages', { api: API, config: { ...ON, on: false }, limits: HOUR_LEFT(99) }, async s => {
    const t = s.say('hello'); await s.reply()
    const l = await s.until(() => { const x = s.json('limits.json'); return x?.seven_day && x }, 5000, 'the saved limits')
    ok(l.five_hour.used === 42.5 && l.seven_day.used === 61, 'wrong percentages: ' + JSON.stringify(l))
    ok(l.five_hour.resetsAt === API.fiveReset * 1000 && l.seven_day.resetsAt === API.sevenReset * 1000, 'wrong reset times')
    ok(s.json('marks.json')?.length === 1, 'no mark in the history')
    return `request sent after ${secs(s.requests()[0].t - t)}`
  }],
  reset: ['threshold reached: the request leaves only after the reset', () => { const at = (sec(Date.now()) + 32) * 1000; return { api: { ...API, five: 1 }, config: ON, limits: { time: Date.now(), five_hour: { used: 85, resetsAt: at } }, at } }, async (s, { at }) => {
    s.say('hello'); await s.paused()
    ok(s.requests().length === 0, 'a request left during the pause')
    await s.reply(1, 60000)
    const first = s.requests()[0].t
    ok(first >= at, 'the request left before the reset')
    ok(first - at < 14000, 'too long after the reset')
    await s.until(() => !s.marks().length, 5000, 'the mark to go')
    return `sent ${secs(first - at)} after the reset`
  }],
  middle: ['threshold reached in the middle of a turn, then the pause is switched off', { api: { ...API, five: 85, tools: 2 }, config: ON }, async s => {
    s.say('do two steps'); await s.paused(); await sleep(12000)
    ok(s.requests().length === 1, 'requests during the pause: ' + s.requests().length)
    const t = Date.now(); s.set({ ...ON, on: false }); await s.reply()
    const second = s.requests()[1].t
    ok(second - t < 13000, 'took too long to resume')
    return `resumed ${secs(second - t)} after switching off`
  }],
  agent: ['a subagent waits too and resumes when the threshold is raised', { api: { ...API, five: 85, tools: 1, agents: 1 }, config: ON }, async s => {
    s.say('start a subagent'); await s.paused(); await sleep(3000)
    ok(!s.requests().some(r => r.sub), 'the subagent sent a request during the pause')
    s.set({ ...ON, five_hour: { on: true, limit: 90 } })
    await s.until(() => s.requests().some(r => r.sub), 20000, 'the subagent')
  }],
  many: ['three subagents wait at once without getting in each other’s way', { api: { ...API, five: 85, tools: 1, agents: 3 }, config: ON }, async s => {
    s.say('start three subagents'); await s.paused(); await sleep(5000)
    ok(!s.requests().some(r => r.sub), 'a subagent sent a request during the pause')
    ok(s.marks().length === 1, 'extra marks')
    s.set({ ...ON, on: false })
    await s.until(() => s.requests().filter(r => r.sub && r.steps === 0).length === 3, 20000, 'three subagents')
    await s.until(() => !s.marks().length, 8000, 'the mark to go')
    const failed = fs.readFileSync(s.debug, 'utf8').split('\n').filter(l => /limit-pause.*(hook skipped|could not write)/.test(l))
    ok(!failed.length, 'the mod failed: ' + failed[0]?.slice(0, 200))
  }],
  nodata: ['a broken limits file: no pause, no hanging', { api: API, config: ON, rawLimits: '{"time": 17' }, async s => { s.say('hello'); await s.reply() }],
  badconfig: ['a broken settings file: no pause, no hanging', { api: API, config: '10 fast', limits: HOUR_LEFT(99) }, async s => { s.say('hello'); await s.reply() }],
  week: ['the weekly threshold', { api: API, config: { ...ON, seven_day: { on: true, limit: 60 } }, limits: { time: Date.now(), five_hour: { used: 5, resetsAt: now + 3600e3 }, seven_day: { used: 87, resetsAt: now + 4 * 86400e3 } } }, async s => {
    s.say('hello'); const { text } = await s.paused()
    ok(!s.requests().length && /^weekly usage is 87%/.test(text), 'wrong pause: ' + text)
    s.set({ ...ON, seven_day: { on: false, limit: 60 } }); await s.reply()
    return text
  }],
  fable: ['the Fable limit comes from the app and stops a Fable chat', { api: { ...API, fable: 72, tools: 3 }, config: ON, model: 'claude-fable-5-2', hasApp: true }, async s => {
    s.say('do three steps'); const { text } = await s.paused()
    const before = s.requests().length, l = s.json('limits.json')
    await sleep(6000)
    ok(s.requests().length === before && before <= 2, `requests before the pause: ${before}, after: ${s.requests().length}`)
    ok(l.seven_day_fable.used === 72 && l.five_hour.used === 42.5 && l.seven_day.used === 61, 'wrong reading: ' + JSON.stringify(l))
    ok(s.asked.length === 1, 'the app was asked too often: ' + s.asked.length)
    s.set({ ...ON, seven_day_fable: { on: false, limit: 60 } }); await s.reply()
    return text
  }],
  idle: ['a chat nobody writes to keeps collecting readings', () => ({ api: API, config: ON, hasApp: true, limits: { time: Date.now(), asked: Date.now() - 560e3 } }), async s => {
    await sleep(12000)
    ok(!s.asked.length, 'the app was asked too early')
    await s.until(() => s.asked.length, 65000, 'the app to be asked') // ten minutes after the last time
    const recent = await s.until(() => s.json('recent.json'), 5000, 'the reading')
    ok(recent.length === 1 && recent[0].slice(1).join() === '43,61,10', 'wrong reading: ' + JSON.stringify(recent))
    ok(!s.requests().length, 'a request was sent')
  }],
  opus: ['Fable is used up, an Opus chat keeps working', { api: { ...API, fable: 99 }, config: ON, hasApp: true, limits: { time: now, seven_day_fable: { used: 99, resetsAt: now + 4 * 86400e3 } } }, async s => { s.say('hello'); await s.reply() }],
  early: ['the limit is reset early while a chat is paused', () => ({ api: { ...API, five: 1, seven: 0, fable: 0 }, config: ON, hasApp: true, limits: { time: Date.now(), asked: Date.now() - 105e3, seven_day: { used: 99, resetsAt: API.sevenReset * 1000 } } }), async s => {
    const t = s.say('hello'); await s.paused(); await s.reply(1, 50000)
    return `resumed after ${secs(s.requests()[0].t - t)}, the usual reset was four days away`
  }],
  stale: ['a lagging app summary does not lift the pause', { api: { ...API, five: 81.2, appFive: 78, tools: 2 }, config: ON, hasApp: true }, async s => {
    s.say('do two steps'); await s.paused()
    await s.until(() => s.asked.length === 1, 9000, 'the app to be asked')
    await sleep(11500)
    ok(s.requests().length === 1, 'the pause was lifted by a stale summary')
    ok(s.json('limits.json').five_hour.used === 81.2, 'the exact reading was replaced')
    s.set({ ...ON, on: false }); await s.reply()
  }],
  reload: ['/reload-plugins connects a chat that was already open', { api: API, config: ON, isLate: true }, async s => {
    s.say('hello'); await s.reply(1)
    ok(s.json('limits.json') === null, 'there is a reading before the mod is installed')
    s.installMod()
    s.say('/reload-plugins'); await s.reply(2); s.say('again'); await s.reply(3)
    await s.until(() => s.json('limits.json')?.five_hour?.used === 42.5, 5000, 'the first reading')
  }],
  guard: ['the guard pauses a chat that was open before the installation', { api: { ...API, five: 10 }, config: ON, isLate: true }, async s => {
    s.say('hello'); await s.reply(1)
    s.write('limits.json', HOUR_LEFT(85)); s.installGuard(); await sleep(4000)
    s.say('again'); const { text } = await s.paused()
    await sleep(6000)
    ok(s.requests().length === 1, 'a request left during the pause')
    const t = Date.now(); s.set({ ...ON, on: false }); await s.reply(2)
    await s.until(() => !s.marks().length, 6000, 'the mark to go')
    return `${text}; resumed ${secs(s.requests()[1].t - t)} after switching off`
  }],
  guardturn: ['the guard stops a chat without the mod in the middle of a turn', { api: { ...API, five: 10, tools: 12 }, config: ON, isLate: true }, async s => {
    s.installGuard(); await sleep(1500)
    s.say('do twelve steps'); await s.until(() => s.requests().length >= 2, 20000, 'the second request')
    s.write('limits.json', HOUR_LEFT(85)); await s.paused()
    const before = s.requests().length; await sleep(6000)
    ok(s.requests().length === before && before < 12, `requests before the pause: ${before}, after: ${s.requests().length}`)
    s.set({ ...ON, on: false }); await s.reply()
    return `stopped after ${before} of 13 requests`
  }],
  guardagent: ['the guard stops a working subagent too', { api: { ...API, five: 10, tools: 12, agents: 1 }, config: ON, isLate: true }, async s => {
    s.installGuard(); await sleep(1500)
    s.say('start a subagent'); await s.until(() => s.requests().filter(r => r.sub).length >= 2, 20000, 'the subagent')
    s.write('limits.json', HOUR_LEFT(85)); await s.paused(); await sleep(3000)
    const before = s.requests().filter(r => r.sub).length; await sleep(5000)
    ok(s.requests().filter(r => r.sub).length === before && before < 12, 'the subagent went on: ' + s.requests().filter(r => r.sub).length)
    s.set({ ...ON, on: false }); await s.until(() => s.requests().filter(r => r.sub).length > before, 20000, 'the subagent to resume')
    return `the subagent stopped after ${before} of 13 requests`
  }],
  guardboth: ['with the mod in the chat the guard steps aside', { api: { ...API, five: 85, tools: 2 }, config: ON }, async s => {
    s.installGuard(); await sleep(1500)
    s.say('do two steps'); const mark = await s.paused(); await sleep(6000)
    ok(mark.budget !== undefined && s.marks().every(m => m.budget !== undefined), 'the pause is not held by the mod')
    s.set({ ...ON, on: false }); await s.reply()
  }],
  expired: ['a finished window does not make old percentages look fresh', () => { const at = sec(Date.now()) + 14; return { api: { ...API, fiveReset: at, delay: 3000 }, config: { ...ON, on: false }, at: at * 1000 } }, async (s, { at }) => {
    s.say('hello'); await s.reply(1)
    await s.until(() => s.json('limits.json')?.seven_day.used === 61, 5000, 'the first reading')
    await sleep(Math.max(0, at - Date.now()) + 1500) // the 5-hour window is over and disappears from the chat's list
    s.write('limits.json', { time: Date.now(), seven_day: { used: 5, resetsAt: API.sevenReset * 1000 } }) // meanwhile the weekly limit was reset, another chat knows
    s.say('again'); await s.until(() => s.requests().length === 2, 20000, 'the second request')
    const { seven_day } = s.json('limits.json') // the reply is still on its way
    ok(seven_day.used === 5, 'an old percentage passed for a fresh one: ' + JSON.stringify(seven_day))
  }],
  stop: ['Stop during a pause ends the turn and sends nothing', { api: API, config: ON, limits: HOUR_LEFT(99) }, async s => {
    s.say('hello'); await s.paused()
    const t = Date.now()
    s.send({ type: 'control_request', request_id: 'r1', request: { subtype: 'interrupt' } })
    await s.reply(1, 9000)
    const took = Date.now() - t
    await s.until(() => !s.marks().length, 6000, 'the mark to go'); await sleep(1500)
    ok(!s.requests().length, 'a request left after Stop')
    return `stopped in ${took} ms`
  }],
  soak: ['a long pause', { api: API, config: ON, limits: { time: now, five_hour: { used: 99, resetsAt: now + 5 * 3600e3 } } }, async s => {
    s.say('hello'); const first = await s.paused()
    await sleep(Number(process.env.SOAK_MIN ?? 25) * 60e3)
    ok(!s.requests().length, 'a request left during the pause')
    const last = s.marks()[0]
    ok(last && Date.now() - last.time < 45000, 'the mark is out of date')
    s.set({ ...ON, on: false }); await s.reply()
    return `the hook used ${Math.round(first.budget - last.budget)} ms of its own time, ${Math.round(last.budget)} ms left`
  }],
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(scenarios).filter(n => n !== 'soak')
const queue = [...names]
let failed = 0
async function worker() {
  for (let n; (n = queue.shift()); ) {
    const [title, options, run] = scenarios[n], t = Date.now()
    let s
    try {
      const o = typeof options === 'function' ? options() : options
      s = await session({ name: n, ...o })
      const detail = await run(s, o)
      console.log(`✔ ${n}: ${title} [${sec(Date.now() - t)} s]${detail ? '\n    ' + detail : ''}`)
    } catch (e) {
      failed++
      console.log(`✘ ${n}: ${title} [${sec(Date.now() - t)} s]\n    ${e.message}`)
    } finally { await s?.close() }
  }
}
await Promise.all([worker(), worker()])
console.log(failed ? `Failed: ${failed}` : `All passed: ${names.length}`)
process.exit(failed ? 1 : 0)
