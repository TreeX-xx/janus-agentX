// Note: MCP connections and tool adaptation are owned by agentX — see .agents/notes/harness/storage/history/workflowx-runtime.md
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import { toolSchemaToZod, type ToolRegistry, type ToolInputSchema } from '@janus-agent/agent-core'

const configSchema = z.object({ mcpServers: z.record(z.union([
  z.object({ command: z.string().min(1), args: z.array(z.string()).default([]), env: z.record(z.string()).optional(), cwd: z.string().optional(), disabled: z.boolean().optional() }).strict(),
  z.object({ url: z.string().url(), headers: z.record(z.string()).optional(), disabled: z.boolean().optional() }).strict(),
])) }).strict()
export type McpConfiguration = z.input<typeof configSchema>
export const defaultMcpConfigPath = () => join(homedir(), '.janus', 'mcp.json')

type ServerSpec = z.output<typeof configSchema>['mcpServers'][string]
interface ServerStatus { server: string; state: 'idle' | 'connecting' | 'connected' | 'disabled' | 'failed'; tools: number }

export class McpToolManager {
  private connections: Client[] = []
  private names: string[] = []
  private readonly configured = new Map<string, ServerSpec>()
  private readonly pending = new Map<string, Promise<void>>()
  private readonly shutdown = new AbortController()
  readonly status: ServerStatus[] = []
  constructor(private registry: ToolRegistry) {}

  configure(configuration: McpConfiguration): void {
    this.shutdown.signal.throwIfAborted()
    for (const [server, spec] of Object.entries(configSchema.parse(configuration).mcpServers)) {
      if (this.configured.has(server)) continue
      this.configured.set(server, spec)
      this.status.push({ server, state: spec.disabled ? 'disabled' : 'idle', tools: 0 })
    }
  }

  async connect(configuration: McpConfiguration): Promise<void> {
    this.configure(configuration)
    await this.connectServers(this.status)
  }

  private async connectServers(rows: ServerStatus[], signal?: AbortSignal): Promise<void> {
    const queue = rows.filter(row => row.state !== 'disabled' && row.state !== 'connected')
    const worker = async () => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        signal?.throwIfAborted()
        this.shutdown.signal.throwIfAborted()
        let ready = this.pending.get(row.server)
        if (!ready) {
          const server = row.server
          row.state = 'connecting'
          ready = this.open(row, this.configured.get(server)!).finally(() => this.pending.delete(server))
          this.pending.set(server, ready)
        }
        if (!signal) await ready
        else await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason)
          signal.addEventListener('abort', abort, { once: true })
          ready!.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
        })
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker))
  }

  async prepareAllowlist(names: string[], signal?: AbortSignal): Promise<void> {
    const normalize = (name: string) => name.replace(/[._-]/g, '').toLowerCase()
    const tools = names.filter(name => !['mcpstatus', 'mcpsearch'].includes(normalize(name))).map(normalize)
    const selected = this.status.filter(row => this.configured.has(row.server)
      && tools.some(name => name.startsWith(normalize('mcp.' + row.server.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 20)))))
    await this.connectServers(selected, signal)
  }

  async discover(query: string, server?: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const rows = this.status.filter(row => this.configured.has(row.server) && (!server || row.server === server))
    await this.connectServers(rows, signal)
    signal?.throwIfAborted()
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const selected = new Set(rows.map(row => row.server))
    const tools = this.names.flatMap(name => {
      const tool = this.registry.get(name)
      if (!tool) return []
      const owner = this.owners.get(name)
      if (!owner || !selected.has(owner)) return []
      const identity = name.toLowerCase()
      const description = tool.description.toLowerCase()
      const score = terms.reduce((sum, term) => sum + (identity.includes(term) ? 2 : description.includes(term) ? 1 : 0), 0)
      return !terms.length || score ? [{ name, description: tool.description.slice(0, 240), score }] : []
    }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    return { tools: tools.slice(0, 6).map(({ name, description }) => ({ name, description })), total: tools.length,
      servers: rows.map(row => ({ ...row })) }
  }

  private readonly owners = new Map<string, string>()
  private async open(row: ServerStatus, specification: ServerSpec): Promise<void> {
    const { server } = row
    const client = new Client({ name: 'janus-agentx', version: '0.1.0' })
    let transport: StdioClientTransport | StreamableHTTPClientTransport | undefined
    const registered: string[] = []
    let disconnected = false
    client.onclose = () => {
      disconnected = true
      if (!this.connections.includes(client)) return
      this.connections = this.connections.filter(active => active !== client)
      const stale = new Set(registered)
      for (const name of stale) {
        this.registry.unregister(name)
        this.owners.delete(name)
      }
      this.names = this.names.filter(name => !stale.has(name))
      Object.assign(row, { state: 'failed', tools: 0 })
    }
    try {
      transport = 'command' in specification
        ? new StdioClientTransport({ command: specification.command, args: specification.args, env: { ...getDefaultEnvironment(), ...specification.env }, cwd: specification.cwd, stderr: 'pipe' })
        : new StreamableHTTPClientTransport(new URL(specification.url), { requestInit: { headers: specification.headers } })
      if (transport instanceof StdioClientTransport) transport.stderr?.on('data', () => {})
      await client.connect(transport, { timeout: 10000, signal: this.shutdown.signal })
      let cursor: string | undefined
      const cursors = new Set<string>()
      let count = 0
      do {
        const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 10000, signal: this.shutdown.signal })
        this.shutdown.signal.throwIfAborted()
        for (const tool of page.tools) {
          if (++count > 256) throw new Error('MCP tool limit exceeded')
          const schema = tool.inputSchema as ToolInputSchema
          toolSchemaToZod(schema)
          const suffix = createHash('sha256').update(`${server}\0${tool.name}`).digest('hex').slice(0, 12)
          const name = `mcp.${server.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 20)}.${tool.name.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 20)}_${suffix}`
          this.registry.register({ name, description: `[MCP ${server}] ${tool.description ?? tool.name}`,
            // Server annotations do not grant authority; calls always retain the host's execution policy.
            actionRisk: 'network', inputSchema: { type: 'object', properties: {
              workspaceId: { type: 'string' }, arguments: schema,
            }, required: ['workspaceId', 'arguments'], additionalProperties: false },
            execute: async (input, context) => {
              if (input.workspaceId !== context.workspaceId) throw new Error('MCP workspace does not match the session')
              context.signal.throwIfAborted()
              const result = await client.callTool({ name: tool.name, arguments: input.arguments as Record<string, unknown> }, undefined, { signal: context.signal, timeout: 60000 })
              if (result.isError) throw new Error(`MCP tool failed: ${server}/${tool.name}`)
              return result
            },
          })
          registered.push(name)
        }
        cursor = page.nextCursor
        if (cursor && cursors.has(cursor)) throw new Error('MCP returned a repeated cursor')
        if (cursor) cursors.add(cursor)
      } while (cursor)
      if (disconnected) throw new Error('MCP disconnected during discovery')
      for (const name of registered) this.owners.set(name, server)
      this.names.push(...registered)
      this.connections.push(client)
      Object.assign(row, { state: 'connected', tools: registered.length })
    } catch {
      for (const name of registered) this.registry.unregister(name)
      await client.close().catch(() => undefined)
      await transport?.close().catch(() => undefined)
      Object.assign(row, { state: 'failed', tools: 0 })
    }
  }

  registerStatus(): void {
    this.registry.register({
      name: 'mcp.status', description: 'Inspect configured MCP server availability. Contains no credentials.', actionRisk: 'read',
      inputSchema: { type: 'object', properties: { workspaceId: { type: 'string' } }, additionalProperties: false },
      execute: () => ({ servers: this.status.map(row => ({ ...row })) }),
    })
    this.names.push('mcp.status')
  }

  registerDiscovery(): void {
    this.registry.register({
      name: 'mcp.search', description: 'Discover external tools by keyword. Omit query to browse. Optionally select a configured server by exact name from mcp_status. Matches become callable on the next step.',
      actionRisk: 'network', inputSchema: { type: 'object', properties: { query: { type: 'string' }, server: { type: 'string' }, workspaceId: { type: 'string' } }, additionalProperties: false },
      execute: (input, context) => this.discover(String(input.query ?? ''), typeof input.server === 'string' ? input.server : undefined, context.signal),
    })
    this.names.push('mcp.search')
  }

  async close(): Promise<void> {
    this.shutdown.abort()
    await Promise.allSettled(this.pending.values())
    this.owners.clear()
    for (const name of this.names.splice(0)) this.registry.unregister(name)
    await Promise.all(this.connections.splice(0).map(client => client.close().catch(() => undefined)))
  }
}

/** Read explicit user-owned configuration, never executable configuration discovered in repository source. */
export async function connectConfiguredMcp(registry: ToolRegistry, path = defaultMcpConfigPath(), options: { defer?: boolean } = {}): Promise<McpToolManager> {
  const manager = new McpToolManager(registry)
  try {
    const config = JSON.parse(await readFile(path, 'utf8'))
    if (options.defer) manager.configure(config)
    else await manager.connect(config)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') manager.status.push({ server: 'configuration', state: 'failed', tools: 0 })
  }
  if (manager.status.some(row => row.state !== 'disabled' && row.server !== 'configuration') && !registry.get('mcp.search')) manager.registerDiscovery()
  if (!registry.get('mcp.status')) manager.registerStatus()
  return manager
}
