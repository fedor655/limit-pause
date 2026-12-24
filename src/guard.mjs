// The guard: a hook from settings.json that pauses chats the mod is not in.
// Claude Code cannot load a mod into a chat that is already open, but it does pick up hooks right away.
// So chats that were open during the installation are covered too. The guard has no source of percentages itself,
// it uses the readings of chats that do have the mod. Where the mod is present, the guard steps aside.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanConfig, cleanReading, decide, explain } from './policy.mjs'

const data = path.dirname(fileURLToPath(import.meta.url))
const CHECK = 5000
const BEAT_LOST = 180e3 // a chat with the mod reports every minute
const SHOW_AGAIN = 600e3

const readJson = name => { try { return JSON.parse(fs.readFileSync(path.join(data, name), 'utf8').replace(/^\uFEFF/, '')) } catch { return null } }
const sleep = ms => new Promise(done => setTimeout(done, ms))

function writeJson(name, value) {
  const file = path.join(data, name), temp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(temp, JSON.stringify(value))
    fs.renameSync(temp, file)
  } catch { try { fs.unlinkSync(temp) } catch {} }
}

// The hook does not say which model the chat uses, so take the last one from its transcript.
function lastModel(input) {
  let file = input.transcript_path ?? ''
  if (input.agent_id) file = path.join(file.replace(/\.jsonl$/, ''), 'subagents', `agent-${input.agent_id}.jsonl`)
  try {
    const size = fs.statSync(file).size, part = Buffer.alloc(Math.min(size, 1 << 19)), fd = fs.openSync(file, 'r')
    try { fs.readSync(fd, part, 0, part.length, size - part.length) } finally { fs.closeSync(fd) }
    return [...part.toString('latin1').matchAll(/"model":"(claude-[\w.-]+)/g)].at(-1)?.[1]
  } catch { return undefined }
}

// A paused chat without the mod cannot say why it is silent, so the window does it.
function showWindow() {
  if (Date.now() - (readJson('shown.json')?.time ?? 0) < SHOW_AGAIN) return
  writeJson('shown.json', { time: Date.now() })
  try { spawn(path.join(data, 'LimitPause.exe'), [], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref() } catch {}
}

const isParentAlive = () => { try { process.kill(process.ppid, 0); return true } catch (e) { return e.code !== 'ESRCH' } }

async function main() {
  if (!cleanConfig(readJson('config.json')).on) return
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const input = JSON.parse(text)
  const id = String(input.session_id ?? '').replace(/[^\w-]/g, '')
  if (!id || Date.now() - (readJson(`chats/${id}.json`)?.time ?? 0) < BEAT_LOST) return

  const mark = `waiting/${id}.json`
  let isMarked = false
  try {
    for (; isParentAlive(); await sleep(CHECK)) {
      const now = Date.now(), config = cleanConfig(readJson('config.json'))
      try { fs.writeFileSync(path.join(data, 'wanted'), '') } catch {} // asks chats with the mod for fresh percentages
      const reading = cleanReading(readJson('limits.json'))
      let decision = decide(config, reading, now)
      if (!decision.hold && decide(config, reading, now, 'fable').hold) decision = decide(config, reading, now, lastModel(input))
      if (!decision.hold) return
      writeJson(mark, { time: now, text: explain(decision, now, config.lang), until: decision.until })
      if (!isMarked) { isMarked = true; showWindow() }
    }
  } finally {
    if (isMarked) try { fs.unlinkSync(path.join(data, mark)) } catch {}
  }
}

// Whatever goes wrong here, the chat must go on.
main().catch(() => {}).finally(() => process.exit(0))
