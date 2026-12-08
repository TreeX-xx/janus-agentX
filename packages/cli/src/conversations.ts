/**
 * @file Multi-conversation registry (framework-agnostic: no Electron/React/Ink).
 * @description Mirrors the JanusX `useJanusChat` registry semantics —
 * per-conversation messages + tool traces + in-memory `ChatSessionRuntime`
 * with one active id — behind a pluggable `ConversationStorePort`. The CLI
 * wires the file store (`~/.janus/history/<id>.jsonl`); JanusX keeps its
 * `janusChat` IPC and can adapt this registry later without touching turns.
 */
import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ChatSessionRuntime, TOOL_TRACE_MAX_ENTRIES, type ChatTodoItem, type ChatToolTraceEntry } from '@janus-agent/chat-core'

export const DEFAULT_CONVERSATION_TITLE = 'New conversation'
export const MAX_TITLE_CHARS = 80

export interface PersistedMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
}

export interface PersistedConversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messages: PersistedMessage[]
  toolTraces: ChatToolTraceEntry[]
  /** Live todo snapshot for the sticky bar above the composer (empty = hidden). */
  todos: ChatTodoItem[]
  /** Latest compaction summary; rehydrated into ChatSessionRuntime on load. */
  compactionSummary?: string
  /** Head key the summary absorbed; skips redundant re-summarization. */
  compactionKey?: string
}

export interface ConversationSummary {
  id: string
  title: string
  updatedAt: number
  turnCount: number
  active: boolean
}

export interface ConversationStorePort {
  list(): Promise<PersistedConversation[]>
  save(conversation: PersistedConversation): Promise<void>
  remove(id: string): Promise<void>
}

function sanitizeMessages(value: unknown): PersistedMessage[] {
  if (!Array.isArray(value)) return []
  return (value as Array<Record<string, unknown>>)
    .filter((message) =>
      (message.role === 'user' || message.role === 'assistant' || message.role === 'system')
      && typeof message.content === 'string')
    .map((message) => ({ role: message.role as PersistedMessage['role'], content: message.content as string }))
}

function sanitizeSummary(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  return value.slice(0, maxChars)
}

function sanitizeConversation(value: unknown): PersistedConversation | null {
  const record = value as Record<string, unknown> | null
  if (!record || typeof record.id !== 'string' || !record.id) return null
  return {
    id: record.id,
    title: typeof record.title === 'string' && record.title ? record.title : DEFAULT_CONVERSATION_TITLE,
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : Date.now(),
    messages: sanitizeMessages(record.messages),
    toolTraces: Array.isArray(record.toolTraces) ? record.toolTraces as ChatToolTraceEntry[] : [],
    todos: sanitizeTodos(record.todos),
    compactionSummary: sanitizeSummary(record.compactionSummary, 16_000),
    compactionKey: sanitizeSummary(record.compactionKey, 512),
  }
}

const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed', 'cancelled'])

function sanitizeTodos(value: unknown): ChatTodoItem[] {
  if (!Array.isArray(value)) return []
  return (value as Array<Record<string, unknown>>)
    .filter((todo) =>
      typeof todo.content === 'string' && todo.content.trim()
      && typeof todo.status === 'string' && TODO_STATUSES.has(todo.status))
    .slice(0, 20)
    .map((todo) => ({ content: (todo.content as string).slice(0, 200), status: todo.status as ChatTodoItem['status'] }))
}

export function memoryConversationStore(seed: PersistedConversation[] = []): ConversationStorePort {
  const records = new Map<string, PersistedConversation>(
    seed.map((conversation) => [conversation.id, structuredClone(conversation)]),
  )
  return {
    list: async () => [...records.values()].map((conversation) => structuredClone(conversation)),
    save: async (conversation) => { records.set(conversation.id, structuredClone(conversation)) },
    remove: async (id) => { records.delete(id) },
  }
}

export function defaultHistoryDir(): string {
  return join(homedir(), '.janus', 'history')
}

// Note: .agents/notes/agent/harness-reliability.md — legacy snapshots are valid first journal entries.
interface ConversationUpdate {
  format: 'janus-conversation-update-v1'
  title: string
  updatedAt: number
  messages: PersistedMessage[]
  resetMessages?: boolean
  receipts: ChatToolTraceEntry[]
  resetReceipts?: boolean
  todos: ChatTodoItem[]
  compactionSummary?: string
  compactionKey?: string
}

function applyUpdate(data: PersistedConversation, update: ConversationUpdate): void {
  if (!Array.isArray(update.messages) || !Array.isArray(update.receipts) || !Array.isArray(update.todos)
    || typeof update.title !== 'string' || typeof update.updatedAt !== 'number'
    || update.receipts.some(receipt => !receipt || typeof receipt.toolName !== 'string')) throw new Error('Invalid conversation journal update')
  data.title = update.title
  data.updatedAt = update.updatedAt
  if (update.resetMessages) data.messages = []
  data.messages.push(...sanitizeMessages(update.messages))
  if (update.resetReceipts) data.toolTraces = []
  for (const receipt of update.receipts) {
    if (receipt.callId) data.toolTraces = data.toolTraces.filter(previous =>
      previous.callId !== receipt.callId || previous.turnId !== receipt.turnId)
    data.toolTraces.push(receipt)
  }
  data.toolTraces = data.toolTraces.slice(-TOOL_TRACE_MAX_ENTRIES)
  data.todos = sanitizeTodos(update.todos)
  data.compactionSummary = update.compactionSummary
  data.compactionKey = update.compactionKey
}

export function fileConversationStore(
  dir: string = defaultHistoryDir(),
  onError?: (error: unknown, operation: 'list' | 'save' | 'remove') => void,
): ConversationStorePort {
  const previous = new Map<string, PersistedConversation>()
  let writes: Promise<void> = Promise.resolve()
  const queue = (operation: () => Promise<void>, kind: 'save' | 'remove') => {
    writes = writes.then(operation).catch(error => { onError?.(error, kind) })
    return writes
  }
  const fileFor = (id: string) => {
    if (!id || id !== basename(id) || /[\\\\/]/.test(id)) throw new Error('Invalid conversation identifier')
    return join(dir, id + '.jsonl')
  }
  const snapshot = (data: PersistedConversation) => ({ ...data, messages: data.messages.slice(), toolTraces: data.toolTraces.slice(),
    todos: data.todos?.slice() ?? [] })
  return {
    async list() {
      await writes
      const conversations: PersistedConversation[] = []
      try {
        await mkdir(dir, { recursive: true })
        for (const name of await readdir(dir)) {
          if (!name.endsWith('.jsonl')) continue
          let data: PersistedConversation | null = null
          let contents: string
          try { contents = await readFile(join(dir, name), 'utf8') }
          catch (error) { onError?.(error, 'list'); continue }
          for (const line of contents.split('\n')) {
            if (!line.trim()) continue
            try {
              const entry = JSON.parse(line)
              if (entry?.format === 'janus-conversation-update-v1' && data) applyUpdate(data, entry)
              else if (entry?.id && name === entry.id + '.jsonl') data = sanitizeConversation(entry)
            } catch (error) { onError?.(error, 'list') } // retain verified entries across a torn append
          }
          if (data && name === data.id + '.jsonl') {
            previous.set(data.id, snapshot(data))
            conversations.push(data)
          }
        }
      } catch (error) { onError?.(error, 'list') }
      return conversations
    },
    save(conversation) {
      const next = snapshot(conversation)
      return queue(async () => {
        const prior = previous.get(next.id)
        let entry: PersistedConversation | ConversationUpdate = next
        if (prior) {
          const count = prior.messages.length
          const extendsHistory = count <= next.messages.length && prior.messages.every((message, index) =>
            message === next.messages[index] || (message.content === next.messages[index].content && message.role === next.messages[index].role))
          entry = { format: 'janus-conversation-update-v1', title: next.title, updatedAt: next.updatedAt,
            messages: next.messages.slice(extendsHistory ? count : 0), resetMessages: !extendsHistory || undefined,
            receipts: next.toolTraces.filter(trace => !prior.toolTraces.includes(trace)),
            resetReceipts: !next.toolTraces.length && !!prior.toolTraces.length || undefined,
            todos: next.todos, compactionSummary: next.compactionSummary, compactionKey: next.compactionKey }
        }
        await mkdir(dir, { recursive: true })
        await appendFile(fileFor(next.id), '\n' + JSON.stringify(entry) + '\n', { mode: 0o600 })
        previous.set(next.id, next)
      }, 'save')
    },
    remove(id) {
      return queue(async () => {
        await rm(fileFor(id), { force: true })
        previous.delete(id)
      }, 'remove')
    },
  }
}

export interface ConversationRecord {
  data: PersistedConversation
  chatSession: ChatSessionRuntime
}

function sortByRecency(records: Iterable<ConversationRecord>): ConversationRecord[] {
  return [...records].sort((a, b) => b.data.updatedAt - a.data.updatedAt || (b.data.createdAt - a.data.createdAt))
}

export function titleFromPrompt(prompt: string): string {
  const normalized = prompt.trim().replace(/\s+/g, ' ')
  if (!normalized) return DEFAULT_CONVERSATION_TITLE
  return normalized.slice(0, MAX_TITLE_CHARS)
}

export class ConversationRegistry {
  private readonly records = new Map<string, ConversationRecord>()
  private activeId: string
  /** Monotonic clock: keeps recency order deterministic within one millisecond. */
  private lastTick = 0

  private constructor(private readonly store: ConversationStorePort, activeId: string) {
    this.activeId = activeId
  }

  private stamp(): number {
    this.lastTick = Math.max(Date.now(), this.lastTick + 1)
    return this.lastTick
  }

  static async load(store: ConversationStorePort, preferredId?: string): Promise<ConversationRegistry> {
    const persisted = await store.list()
    const registry = new ConversationRegistry(store, '')
    for (const conversation of persisted) {
      const chatSession = new ChatSessionRuntime()
      chatSession.setCompactionState(conversation.compactionSummary ?? null, conversation.compactionKey ?? null)
      // Rehydrate the todo snapshot so the model-facing injection resumes the
      // plan after an app restart (the sticky bar already reads the persisted
      // copy; without this the model never sees it again). Hand-rolled store
      // seeds may omit the field — treat missing as empty.
      if (conversation.todos?.length) chatSession.setTodos(conversation.todos)
      registry.records.set(conversation.id, { data: conversation, chatSession })
      registry.lastTick = Math.max(registry.lastTick, conversation.updatedAt, conversation.createdAt)
    }
    if (preferredId && registry.records.has(preferredId)) {
      registry.activeId = preferredId
    } else if (preferredId) {
      registry.activeId = registry.createRecord({ id: preferredId, title: DEFAULT_CONVERSATION_TITLE })
      await registry.persist(registry.activeId)
    } else if (registry.records.size === 0) {
      registry.activeId = registry.createRecord({ title: DEFAULT_CONVERSATION_TITLE })
      await registry.persist(registry.activeId)
    } else {
      registry.activeId = sortByRecency(registry.records.values())[0].data.id
    }
    return registry
  }

  private createRecord(init: { id?: string; title?: string }): string {
    const now = this.stamp()
    const id = init.id ?? randomUUID()
    this.records.set(id, {
      data: {
        id,
        title: init.title ?? DEFAULT_CONVERSATION_TITLE,
        createdAt: now,
        updatedAt: now,
        messages: [],
        toolTraces: [],
        todos: [],
      },
      chatSession: new ChatSessionRuntime(),
    })
    return id
  }

  async persist(id: string): Promise<void> {
    const record = this.records.get(id)
    if (!record) return
    record.data.updatedAt = this.stamp()
    await this.store.save(record.data)
  }

  getActive(): ConversationRecord {
    const record = this.records.get(this.activeId)
    if (!record) throw new Error('No active conversation')
    return record
  }

  getActiveId(): string {
    return this.activeId
  }

  list(): ConversationSummary[] {
    return sortByRecency(this.records.values()).map((record) => ({
      id: record.data.id,
      title: record.data.title,
      updatedAt: record.data.updatedAt,
      turnCount: record.data.messages.filter((message) => message.role === 'user').length,
      active: record.data.id === this.activeId,
    }))
  }

  /**
   * Matches exact id, then 1-based position in recency order for all-digit
   * refs (list numbers are the primary affordance), then unique id prefix.
   * Full ids always exact-match, so digit-leading ids stay addressable.
   */
  resolveRef(ref: string): string | null {
    const trimmed = ref.trim()
    if (!trimmed) return null
    if (this.records.has(trimmed)) return trimmed
    if (/^\d+$/.test(trimmed)) {
      const index = Number(trimmed)
      if (Number.isInteger(index) && index >= 1) {
        return this.list()[index - 1]?.id ?? null
      }
      return null
    }
    const prefix = [...this.records.keys()].filter((id) => id.startsWith(trimmed))
    return prefix.length === 1 ? prefix[0] : null
  }

  async create(title?: string): Promise<string> {
    const normalized = title?.trim().replace(/\s+/g, ' ').slice(0, MAX_TITLE_CHARS)
    this.activeId = this.createRecord({ title: normalized || DEFAULT_CONVERSATION_TITLE })
    await this.persist(this.activeId)
    return this.activeId
  }

  async switch(ref: string): Promise<ConversationSummary | null> {
    const id = this.resolveRef(ref)
    if (!id) return null
    this.activeId = id
    const record = this.records.get(id)
    if (!record) return null
    return {
      id: record.data.id,
      title: record.data.title,
      updatedAt: record.data.updatedAt,
      turnCount: record.data.messages.filter((message) => message.role === 'user').length,
      active: true,
    }
  }

  async rename(ref: string, title: string): Promise<ConversationSummary | null> {
    const normalized = title.trim().replace(/\s+/g, ' ').slice(0, MAX_TITLE_CHARS)
    if (!normalized) return null
    const id = this.resolveRef(ref)
    const record = id ? this.records.get(id) : undefined
    if (!record) return null
    record.data.title = normalized
    await this.persist(id as string)
    return {
      id: record.data.id,
      title: record.data.title,
      updatedAt: record.data.updatedAt,
      turnCount: record.data.messages.filter((message) => message.role === 'user').length,
      active: record.data.id === this.activeId,
    }
  }

  /** Deletes one conversation; never leaves the registry empty. Returns the new active id. */
  async delete(ref: string): Promise<string | null> {
    const id = this.resolveRef(ref)
    if (!id) return null
    this.records.delete(id)
    await this.store.remove(id)
    if (this.records.size === 0) {
      this.activeId = this.createRecord({ title: DEFAULT_CONVERSATION_TITLE })
      await this.persist(this.activeId)
    } else if (this.activeId === id) {
      this.activeId = sortByRecency(this.records.values())[0].data.id
    }
    return this.activeId
  }

  /** Clears the active conversation history and its loaded-file evidence. */
  async resetActive(): Promise<void> {
    const record = this.getActive()
    record.data.messages = []
    record.data.toolTraces = []
    record.data.todos = []
    delete record.data.compactionSummary
    delete record.data.compactionKey
    record.chatSession = new ChatSessionRuntime()
    await this.persist(record.data.id)
  }

  /** Start a blank interactive view while retaining durable sessions available to /resume. */
  async freshStart(): Promise<string> {
    const active = this.getActive().data
    if (!active.messages.length && !active.toolTraces.length && !active.todos?.length && active.title === DEFAULT_CONVERSATION_TITLE) return active.id
    return this.create()
  }
}
