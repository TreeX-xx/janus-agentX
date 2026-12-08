import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentRuntime, ToolRegistry, createToolPreview } from '@janus-agent/agent-core'
import { McpToolManager } from '../src/mcp.js'
const managers: McpToolManager[] = []
const roots: string[] = []
const fixture = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
describe('shared MCP connections', () => {
  it('discovers and executes stdio tools and unregisters them on close', async () => {
    const registry = new ToolRegistry(); const manager = new McpToolManager(registry); managers.push(manager)
    await manager.connect({ mcpServers: { fixture: { command: process.execPath, args: [fixture] }, disabled: { command: 'unused', disabled: true } } })
    expect(manager.status).toEqual([{ server: 'fixture', state: 'connected', tools: 2 }, { server: 'disabled', state: 'disabled', tools: 0 }])
    const echo = registry.list().find(tool => tool.name.includes('.echo_'))!
    expect(echo.actionRisk).toBe('network')
    const input = { workspaceId: 'w', arguments: { text: 'hello' } }
    const tool = registry.validateCall({ toolName: echo.name, input })
    expect(await tool.execute(input, { workspaceId: 'w', workspaceRoot: '.', signal: new AbortController().signal })).toMatchObject({ content: [{ text: 'hello' }] })
    await manager.close()
    expect(registry.list()).toEqual([])
  }, 15000)
  it('shares one handshake, warms a pinned tool, cancels only its call and leaves the other service idle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'janus-mcp-call-')); roots.push(root)
    const runtime = createAgentRuntime({ resolveWorkspaceRoot: async () => root })
    const manager = new McpToolManager(runtime.registry); managers.push(manager)
    manager.configure({ mcpServers: { selected: { command: process.execPath, args: [fixture] }, other: { command: process.execPath, args: [fixture] } } })
    await Promise.all([manager.prepareAllowlist(['mcp_selected_echo_123']), manager.discover('wait', 'selected')])
    expect(manager.status.map(row => [row.state, row.tools])).toEqual([['connected', 2], ['idle', 0]])
    const session = await runtime.createSession({ workspaceId: 'w', workspaceRoot: root, approvalMode: 'auto-run' }, 'test')
    const wait = (await manager.discover('wait', 'selected')).tools[0]
    const controller = new AbortController()
    const pending = runtime.executeTool({ sessionId: session.id, call: { toolName: wait.name, input: { workspaceId: 'w', arguments: {} } } }, 'test', controller.signal)
    setTimeout(() => controller.abort(), 20)
    expect((await pending).status).toBe('cancelled')
    expect(runtime.getSession(session.id)?.status).toBe('running')
    const echo = (await manager.discover('echo', 'selected')).tools[0]
    const next = await runtime.executeTool({ sessionId: session.id, call: { toolName: echo.name, input: { workspaceId: 'w', arguments: { text: 'still active' } } } }, 'test')
    expect(next).toMatchObject({ status: 'completed', output: { content: [{ text: 'still active' }] } })
    await runtime.cancelSession(session.id)
  })

  it('retains runtime approval policy and cancels remote calls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wfx-mcp-')); roots.push(root)
    const runtime = createAgentRuntime({ resolveWorkspaceRoot: async () => root })
    const manager = new McpToolManager(runtime.registry); managers.push(manager)
    await manager.connect({ mcpServers: { fixture: { command: process.execPath, args: [fixture] } } })
    const session = await runtime.createSession({ workspaceId: 'w', workspaceRoot: root, approvalMode: 'per-action' }, 'test')
    let approvals = 0
    runtime.onEvent(event => {
      if (event.type === 'approval-requested') { approvals++; runtime.resolveApproval({ ...event.request, approvalId: event.request.id, approved: false }, 'test') }
    })
    const echo = runtime.registry.list().find(tool => tool.name.includes('.echo_'))!
    const input = { workspaceId: 'w', arguments: { text: 'blocked' } }
    const denied = await runtime.executeTool({ sessionId: session.id, call: { toolName: echo.name, input, preview: createToolPreview(echo.name, input) } }, 'test')
    expect(approvals).toBe(1)
    expect(denied.status).not.toBe('completed')
    const wait = runtime.registry.list().find(tool => tool.name.includes('.wait_'))!
    const controller = new AbortController()
    const pending = runtime.registry.get(wait.name)!.execute({ workspaceId: 'w', arguments: {} }, { workspaceId: 'w', workspaceRoot: root, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toThrow()
    await runtime.cancelSession(session.id)
  }, 15000)
  it('drops stale tools on disconnect and reconnects on the next explicit discovery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'janus-mcp-reconnect-')); roots.push(root)
    const pidFile = join(root, 'pid')
    const registry = new ToolRegistry()
    const manager = new McpToolManager(registry); managers.push(manager)
    manager.configure({ mcpServers: { fixture: { command: process.execPath, args: [fixture], env: { JANUS_TEST_PID_FILE: pidFile } } } })
    const [echo] = (await manager.discover('echo', 'fixture')).tools
    const pid = Number(await readFile(pidFile, 'utf8'))
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true)
    process.kill(pid, 'SIGTERM')
    await vi.waitFor(() => expect(manager.status[0].state).toBe('failed'))
    expect(registry.get(echo.name)).toBeUndefined()
    expect((await manager.discover('echo', 'fixture')).tools).toEqual([echo])
    expect(Number(await readFile(pidFile, 'utf8'))).not.toBe(pid)
  })

  it('reports failed configuration without leaking command environment', async () => {
    const manager = new McpToolManager(new ToolRegistry()); managers.push(manager)
    await manager.connect({ mcpServers: { broken: { command: 'nonexistent-wfx-test-command', env: { API_KEY: 'secret' } } } })
    expect(manager.status).toEqual([{ server: 'broken', state: 'failed', tools: 0 }])
    expect(JSON.stringify(manager.status)).not.toContain('secret')
  })
})
