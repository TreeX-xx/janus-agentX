import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChatModel } from '../src/model.js'
import { createStoredResponseStream, streamChatModel } from '../src/model-stream.js'
import { jsonSchema } from 'ai-stream'
import { isContextOverflowError } from '@janus-agent/chat-core'

function events(parts: unknown[]) {
  return new Response(parts.map(part => 'data: ' + JSON.stringify(part) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
}
function responses(id: string) {
  return events([
    { type: 'response.created', response: { id, model: 'fixture', created_at: 1 } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg1' } },
    { type: 'response.output_text.delta', item_id: 'msg1', delta: 'ack' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg1' } },
    { type: 'response.completed', response: { usage: { input_tokens: 20, output_tokens: 1, total_tokens: 21 } } },
  ])
}
async function drain(fn: typeof streamChatModel, options: Record<string, unknown>) {
  const result = await fn(options)
  const parts = []
  for await (const part of result.fullStream!) {
    if (part.type === 'error') throw part.error
    parts.push(part)
  }
  expect(parts.some(part => part.type === 'text-delta')).toBe(true)
}

afterEach(() => vi.unstubAllGlobals())
describe('provider HTTP requests', () => {
  it('uses Chat Completions for a compatible relay and honors an explicit protocol', async () => {
    const paths: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      const path = new URL(url).pathname
      paths.push(path)
      return path.endsWith('/responses') ? responses('resp_a') : events([
        { id: 'chat1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: 'ack' }, finish_reason: 'stop' }] },
      ])
    })
    const config = { baseURL: 'https://relay.invalid/v1', apiKey: 'fixture', modelId: 'fixture' }
    for (const protocol of [undefined, 'responses'] as const) {
      await drain(streamChatModel, { model: createChatModel({ ...config, protocol }), messages: [{ role: 'user', content: 'hello' }] })
    }
    expect(paths).toEqual(['/v1/chat/completions', '/v1/responses'])
  })

  it('reuses only exact history, unchanged settings and the same turn; falls back on an expired ID', async () => {
    const requests: Array<{ input: unknown[]; previous_response_id?: string; store?: boolean }> = []
    let expire = false
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      requests.push(body)
      if (expire && body.previous_response_id) {
        expire = false
        return Response.json({ error: { message: 'Previous response not found', type: 'invalid_request_error', code: 'previous_response_not_found' } }, { status: 400 })
      }
      return responses('resp_' + requests.length)
    })
    const model = createChatModel({ baseURL: 'https://relay.invalid/v1', protocol: 'responses', apiKey: 'fixture', modelId: 'gpt-5' })
    const fn = createStoredResponseStream()
    const messages = [{ role: 'user', content: 'first' }]
    const append = (value: string) => messages.push({ role: 'assistant', content: 'ack' }, { role: 'user', content: value })
    await drain(fn, { model, messages })
    append('second')
    await drain(fn, { model, messages })
    expect(requests[1]).toMatchObject({ store: true, previous_response_id: 'resp_1', input: [{ role: 'user' }] })
    append('third')
    messages[0].content = 'edited first'
    await drain(fn, { model, messages })
    expect(requests[2].previous_response_id).toBeUndefined()
    append('fourth')
    await drain(fn, { model, messages, effort: 'low' })
    expect(requests[3].previous_response_id).toBeUndefined()
    append('fifth')
    expire = true
    await drain(fn, { model, messages, effort: 'low' })
    expect(requests[4].previous_response_id).toBe('resp_4')
    expect(requests[5].previous_response_id).toBeUndefined()
    expect(requests[5].input.length).toBeGreaterThan(1)
    append('sixth')
    await drain(createStoredResponseStream(), { model, messages, effort: 'low' })
    expect(requests[6].previous_response_id).toBeUndefined()
  })

  it('sends only the matching tool result on a stored Responses continuation', async () => {
    const requests: Array<{ previous_response_id?: string; input: unknown[] }> = []
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{"path":"a"}', status: 'completed' }
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)))
      return requests.length > 1 ? responses('resp_final') : events([
        { type: 'response.created', response: { id: 'resp_call', model: 'gpt-5', created_at: 1 } },
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { usage: { input_tokens: 20, output_tokens: 1, total_tokens: 21 } } },
      ])
    })
    const fn = createStoredResponseStream()
    const model = createChatModel({ baseURL: 'https://relay.invalid/v1', protocol: 'responses', apiKey: 'fixture', modelId: 'gpt-5' })
    const tools = { read: { parameters: jsonSchema({ type: 'object', properties: { path: { type: 'string' } } }) } }
    const prompt = { role: 'user', content: 'read a' }
    const first = await fn({ model, tools, messages: [prompt] })
    const observed: unknown[] = []
    for await (const part of first.fullStream!) observed.push(part)
    expect(observed).toContainEqual(expect.objectContaining({ type: 'tool-call', toolName: 'read', args: { path: 'a' } }))
    await drain(fn, { model, tools, messages: [prompt,
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'read', args: { path: 'a' } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'read', result: 'evidence' }] },
    ] })
    expect(requests[1]).toMatchObject({ previous_response_id: 'resp_call', input: [{ type: 'function_call_output', call_id: 'call_1', output: 'evidence' }] })
  })

  it('compacts genuine input exhaustion and distinguishes generic parameter, auth, rate and server errors', () => {
    expect(isContextOverflowError({ statusCode: 400, data: { error: { code: 'context_length_exceeded' } } })).toBe(true)
    expect(isContextOverflowError({ status: 413 })).toBe(true)
    for (const status of [400, 401, 403, 429, 500]) expect(isContextOverflowError({ status, message: 'Unsupported context option' })).toBe(false)
    expect(isContextOverflowError({ name: 'AbortError', message: 'context window exceeded' })).toBe(false)
  })
})
