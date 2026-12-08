// Note: .agents/notes/agent/harness-reliability.md
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CliSession, isSessionValidationError } from '../src/session.js'
import { parseArgs } from '../src/args.js'

const roots: string[] = []
async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'janus-routing-'))
  roots.push(root)
  return root
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

describe('normal CLI tool selection', () => {
  it.each([
    ['请用一句话解释 TCP。', 'chat'], ['请解释如何修复这个报错。', 'chat'], ['请说明如何使用 git push。', 'chat'],
    ['Translate this paragraph', 'chat'], ['Analyze the repository', 'read'], ['解释 src/main.ts', 'read'],
    ['Create main.ts', 'work'], ['continue', 'work'], ['请分析代码，然后修复这个错误', 'work'],
  ])('%s uses %s', async (prompt, profile) => {
    const offered: string[][] = []
    const root = await workspace()
    const session = await CliSession.create({ workspace: root, mcpConfigPath: join(root, 'missing'), model: 'fixture', env: {},
      streamTextFn: async options => {
        offered.push(Object.keys(options.tools as object ?? {}))
        if (profile === 'chat') expect(JSON.stringify(options.messages)).not.toMatch(/todo_write|ask_user|WorkflowX/)
        return { textStream: (async function* () { yield 'answer' })() }
      } })
    if (isSessionValidationError(session)) throw new Error(session.message)
    try {
      await session.sendTurn(prompt)
      if (profile === 'chat') expect(offered).toEqual([[]])
      if (profile === 'read') {
        expect(offered[0]).toEqual(expect.arrayContaining(['workspace_read', 'workspace_search', 'git_diff']))
        expect(offered[0]).not.toContain('workspace_edit')
      }
      if (profile === 'work') expect(offered[0]).toContain('workspace_edit')
      expect(offered[0]).not.toContain('git_push')
      expect(offered[0]).not.toContain('ask_user')
    } finally { await session.close() }
  })

  it('discovers on one server, then executes the promoted schema in the same turn', async () => {
    const root = await workspace()
    const config = join(root, 'mcp.json')
    const fixture = fileURLToPath(new URL('../../node-hosts/tests/fixtures/mcp-server.mjs', import.meta.url))
    await writeFile(config, JSON.stringify({ mcpServers: { alpha: { command: process.execPath, args: [fixture] },
      untouched: { command: process.execPath, args: [fixture] } } }))
    const batches: string[][] = []
    const session = await CliSession.create({ workspace: root, mcpConfigPath: config, model: 'fixture', env: {},
      streamTextFn: async options => {
        const tools = Object.keys(options.tools as object)
        batches.push(tools)
        const name = tools.find(tool => tool.startsWith('mcp_alpha_echo_'))
        const call = batches.length === 1 ? { name: 'mcp_search', args: { query: 'echo', server: 'alpha' } }
          : batches.length === 2 ? { name, args: { arguments: { text: 'remote-result' } } } : undefined
        if (!call) {
          expect(JSON.stringify(options.messages)).toContain('remote-result')
          return { textStream: (async function* () { yield 'found' })() }
        }
        return { textStream: (async function* () {})(), fullStream: (async function* () {
          yield { type: 'tool-call', toolCallId: 'call-' + batches.length, toolName: call.name, args: call.args }
          yield { type: 'finish', finishReason: 'tool-calls' }
        })() }
      } })
    if (isSessionValidationError(session)) throw new Error(session.message)
    try {
      const result = await session.sendTurn('Use the MCP alpha echo tool')
      expect(result.text).toBe('found')
      expect(batches[0]).toContain('mcp_search')
      expect(batches[0].filter(tool => tool.startsWith('mcp_alpha_'))).toHaveLength(0)
      expect(batches[1].filter(tool => tool.startsWith('mcp_alpha_'))).toHaveLength(1)
      expect(batches.flat().some(tool => tool.includes('untouched_'))).toBe(false)
      expect(result.toolTraces.map(trace => trace.status)).toEqual(['completed', 'completed'])
    } finally { await session.close() }
  })

  it('keeps an explicit read profile after a workflow switch', async () => {
    const root = await workspace()
    const batches: string[][] = []
    const session = await CliSession.create({ workspace: root, mcpConfigPath: join(root, 'missing'), toolProfile: 'read', model: 'fixture', env: {},
      streamTextFn: async options => {
        batches.push(Object.keys(options.tools as object))
        return { textStream: (async function* () { yield 'read-only' })() }
      } })
    if (isSessionValidationError(session)) throw new Error(session.message)
    try {
      await session.sendTurn('/xflow')
      await session.sendTurn('Implement the change')
      expect(batches).toHaveLength(1)
      expect(batches[0]).toContain('workspace_read')
      expect(batches[0]).not.toContain('workspace_edit')
      expect(batches[0]).not.toContain('workflow_execute')
    } finally { await session.close() }
  })
  it('validates explicit CLI protocol and profile selection', () => {
    expect(parseArgs(['chat', '--tool-profile', 'read', '--protocol', 'responses', '--', 'hello']).chat).toMatchObject({ toolProfile: 'read', protocol: 'responses' })
    expect(parseArgs(['tui', '--tool-profile', 'invalid']).error).toBeTruthy()
    expect(parseArgs(['chat', '--protocol', 'invalid', 'hello']).error).toBeTruthy()
  })
})
