// Note: .agents/notes/agent/harness-reliability.md
// Run after npm run build. An optional checkout argument compares another built revision.
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { resolve, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const checkout = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)))
const count = Number(process.argv[3] ?? 20)
if (!Number.isInteger(count) || count < 1 || count > 500) throw new Error('Choose 1..500 samples')
const root = await mkdtemp(join(os.tmpdir(), 'janus-harness-bench-'))
const workspace = join(root, 'fixture')
await mkdir(workspace)
const config = join(root, '.janus', 'mcp.json')
await mkdir(join(root, '.janus'))
// Older CLIs derive this file from os.homedir at import time. Keep every run isolated.
os.homedir = () => root
syncBuiltinESMExports()
const { CliSession } = await import(pathToFileURL(join(checkout, 'packages/cli/dist/session.js')))
const catalog = fileURLToPath(new URL('../packages/node-hosts/tests/fixtures/mcp-server.mjs', import.meta.url))
const service = { command: process.execPath, args: [catalog, '12', '150'] }
const scenarios = [
  ['chat', '请用一句话解释 TCP。', {}], ['advice', '请解释如何修复这个报错。', {}],
  ['chat-mcp24', '请用一句话解释 TCP。', { demo0: service, demo1: service }],
  ['repo-read', 'Read README.md', {}],
]
const percentile = (numbers, p) => Number(numbers.slice().sort((a, b) => a - b)[Math.ceil(numbers.length * p) - 1].toFixed(2))
const times = values => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95) })
let requests = []
let readTask = false
globalThis.fetch = async (_url, options) => {
  const body = JSON.parse(options.body)
  requests.push(body)
  const tool = readTask && requests.length === 1
  const item = tool ? { type: 'function_call', status: 'completed', id: 'fc_1', call_id: 'call_1', name: 'workspace_read', arguments: '{"path":"README.md"}' }
    : { type: 'message', id: 'msg_1' }
  const parts = [
    { type: 'response.created', response: { id: 'resp_' + requests.length, model: 'gpt-5', created_at: 1 } },
    { type: 'response.output_item.added', output_index: 0, item },
    ...(tool ? [] : [{ type: 'response.output_text.delta', item_id: item.id, delta: 'done' }]),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { usage: { input_tokens: 20, output_tokens: 1, total_tokens: 21 } } },
  ]
  return new Response(parts.map(part => 'data: ' + JSON.stringify(part) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
}
try {
  await writeFile(join(workspace, 'README.md'), 'fixture-evidence')
  for (const [scenario, prompt, servers] of scenarios) {
    await writeFile(config, JSON.stringify({ mcpServers: servers }))
    const startup = [], first = [], queue = [], totals = []
    let success = 0, firstBody, rounds
    for (let i = 0; i < count; i++) {
      requests = []
      readTask = scenario === 'repo-read'
      const start = performance.now()
      const session = await CliSession.create({ workspace, model: 'gpt-5', apiKey: 'fixture', baseUrl: 'https://fixture.invalid/v1',
        protocol: 'responses', mcpConfigPath: config, env: {}, maxTurns: 3 })
      if (!('sendTurn' in session)) throw new Error(session.message)
      const ready = performance.now()
      let visible, toolReady
      try {
        const result = await session.sendTurn(prompt, { onEvent: ({ event }) => {
          const now = performance.now()
          if (['text_delta', 'reasoning_delta', 'tool_call_start', 'tool_call_ready'].includes(event.type)) visible ??= now
          if (event.type === 'tool_call_ready') toolReady = now
          if (event.type === 'tool_execution_start' && toolReady !== undefined) queue.push(now - toolReady)
        } })
        const finished = performance.now()
        if (result.text.includes('done') && !result.cancelled && (!readTask || result.toolTraces.some(trace => trace.toolName === 'workspace.read' && trace.status === 'completed'))) success++
        if (visible !== undefined) first.push(visible - start)
        startup.push(ready - start)
        totals.push(finished - start)
        firstBody = requests[0]
        rounds = requests.length
      } finally { await session.close() }
    }
    if (success !== count) throw new Error(scenario + ' incomplete: ' + success + '/' + count)
    const schemas = firstBody.tools ?? []
    // Optional output for an exact tokenizer. Contains only this fixed synthetic fixture.
    if (process.env.JANUS_BENCH_SCHEMA_DIR) {
      await mkdir(process.env.JANUS_BENCH_SCHEMA_DIR, { recursive: true })
      await writeFile(join(process.env.JANUS_BENCH_SCHEMA_DIR, scenario + '.json'), JSON.stringify(schemas))
    }
    console.log(JSON.stringify({ scenario, count, success, rounds, tools: schemas.length, firstRequestBytes: Buffer.byteLength(JSON.stringify(firstBody)),
      startupMs: times(startup), startToFirstVisibleMs: times(first), totalMs: times(totals), ...(queue.length ? { readyToDispatchMs: times(queue) } : {}) }))
  }
} finally { await rm(root, { recursive: true, force: true }) }
