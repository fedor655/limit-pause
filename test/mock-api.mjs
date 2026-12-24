// A stand-in for the Claude API: answers like a model and sends the usage limit headers.
// The percentages come from a file, so a test can change them on the fly. No real usage is spent.
import http from 'node:http'
import fs from 'node:fs'

const [, , port, stateFile, logFile] = process.argv
const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
const log = x => fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), ...x }) + '\n')
let count = 0

http.createServer((req, res) => {
  let body = ''
  req.on('data', d => (body += d))
  req.on('end', async () => {
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      log({ other: req.method + ' ' + req.url })
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end('{"type":"error","error":{"type":"not_found_error","message":"mock"}}')
    }
    const q = JSON.parse(body), s = state(), id = 'msg_mock_' + process.pid + '_' + ++count
    const steps = q.messages.filter(m => m.role === 'assistant').length
    const wantsTool = q.tools?.length && s.tools > steps
    const sub = JSON.stringify(q.messages[0]).includes('SUBAGENT')
    log({ request: count, model: q.model, five: s.five, seven: s.seven, steps, sub, tools: q.tools?.length ?? 0 })
    if (s.delay) await new Promise(done => setTimeout(done, s.delay))
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'request-id': 'req_mock_' + count,
      'anthropic-ratelimit-unified-status': 'allowed',
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-reset': String(s.fiveReset),
      'anthropic-ratelimit-unified-5h-status': 'allowed',
      'anthropic-ratelimit-unified-5h-utilization': String(s.five / 100),
      'anthropic-ratelimit-unified-5h-reset': String(s.fiveReset),
      'anthropic-ratelimit-unified-7d-status': 'allowed',
      'anthropic-ratelimit-unified-7d-utilization': String(s.seven / 100),
      'anthropic-ratelimit-unified-7d-reset': String(s.sevenReset),
    })
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
    const finish = index => {
      send('content_block_stop', { index })
      send('message_delta', { delta: { stop_reason: wantsTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } })
      send('message_stop', {})
      res.end()
    }
    send('message_start', { message: { id, type: 'message', role: 'assistant', model: q.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
    if (!wantsTool) {
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'done' } })
      return finish(0)
    }
    const agent = s.agents && steps === 0 && !sub
    const name = agent ? (q.tools.find(t => t.name === 'Agent' || t.name === 'Task')?.name ?? 'Bash') : 'Bash'
    const input = name === 'Bash' ? { command: 'echo step' + steps, description: 'step' } : { description: 'sub', prompt: 'SUBAGENT: run echo', subagent_type: 'general-purpose' }
    const copies = agent ? s.agents : 1
    for (let i = 0; i < copies; i++) {
      send('content_block_start', { index: i, content_block: { type: 'tool_use', id: `toolu_mock_${count}_${i}`, name, input: {} } })
      send('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } })
      if (i < copies - 1) send('content_block_stop', { index: i })
    }
    finish(copies - 1)
  })
}).listen(+port, '127.0.0.1', () => log({ started: +port }))
