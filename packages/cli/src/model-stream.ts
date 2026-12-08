import { streamText, type LanguageModel, type ModelMessage, type Tool } from 'ai-stream'
import type { ChatTurnPorts } from '@janus-agent/janus-agent'
import { effortProviderOptions, normalizeEffort } from './effort.js'

type LegacyPart = Record<string, unknown>
const toolMetadata = new WeakMap<object, Map<string, unknown>>()

interface StoredResponse {
  id: string
  prefix: string[]
  model: unknown
  tools: unknown
  effort: unknown
}

interface Continuation { previous?: StoredResponse }

/** Scope retained provider state to one authorized turn and one set of tool definitions. */
export function createStoredResponseStream(): ChatTurnPorts['streamTextFn'] {
  const state: Continuation = {}
  return options => streamModel(options, state)
}

export const streamChatModel: ChatTurnPorts['streamTextFn'] = options => streamModel(options)

async function streamModel(options: Record<string, unknown>, state?: Continuation): Promise<Awaited<ReturnType<ChatTurnPorts['streamTextFn']>>> {
  const history = options.messages as Array<{ role: string; content: string | LegacyPart[] }>
  const prior = state?.previous
  const continuation = prior && prior.model === options.model && prior.tools === options.tools && prior.effort === options.effort
    && history.length > prior.prefix.length && prior.prefix.every((part, index) => JSON.stringify(history[index]) === part)
    ? prior : undefined
  if (state) state.previous = undefined
  const model = options.model as object
  const scope = state ?? model
  let metadata = toolMetadata.get(scope)
  if (!metadata) {
    metadata = new Map()
    toolMetadata.set(scope, metadata)
  }
  const messages = (continuation ? history.slice(continuation.prefix.length) : history).map((message) => ({
    ...message,
    content: Array.isArray(message.content) ? message.content.map((part) => {
      if (part.type === 'tool-call') {
        const { args, ...rest } = part
        return { ...rest, input: args, providerOptions: metadata.get(String(part.toolCallId)) }
      }
      if (part.type === 'tool-result') {
        const { result, ...rest } = part
        return { ...rest, output: typeof result === 'string' ? { type: 'text', value: result } : { type: 'json', value: result ?? null } }
      }
      return part
    }) : message.content,
  })) as ModelMessage[]
  const tools = Object.fromEntries(Object.entries((options.tools ?? {}) as Record<string, { description?: string; parameters: Tool['inputSchema'] }>)
    .map(([name, tool]) => [name, { description: tool.description, inputSchema: tool.parameters }]))
  const effort = normalizeEffort((options as { effort?: unknown }).effort)
  const effortOptions = effort ? effortProviderOptions(effort) : undefined
  const result = streamText({
    model: options.model as LanguageModel,
    messages,
    allowSystemInMessages: true, // The core assembles ordered system context and recovery messages.
    tools,
    abortSignal: options.abortSignal as AbortSignal,
    maxRetries: 0, // The agent loop owns the retry budget.
    onError: () => undefined, // Errors are rendered through the event stream, never console.
    providerOptions: state ? { openai: { ...effortOptions?.providerOptions.openai, store: true,
      ...(continuation ? { previousResponseId: continuation.id } : {}) } } : effortOptions?.providerOptions,
  })
  return {
    get textStream() { return result.textStream },
    fullStream: (async function* () {
      let text = ''
      let responseId: string | undefined
      let progress = false
      const calls: LegacyPart[] = []
      for await (const part of result.fullStream) {
        switch (part.type) {
          case 'text-delta':
          case 'reasoning-delta':
            progress = true
            if (state && part.type === 'text-delta') text += part.text
            yield { type: part.type, textDelta: part.text }
            break
          case 'tool-input-start':
            progress = true
            yield { type: 'tool-call-streaming-start', toolCallId: part.id, toolName: part.toolName }
            break
          case 'tool-input-delta':
            progress = true
            yield { type: 'tool-call-delta', toolCallId: part.id, argsTextDelta: part.delta }
            break
          case 'tool-call':
            progress = true
            if (state) calls.push({ type: 'tool-call', toolCallId: part.toolCallId, toolName: part.toolName, args: part.input })
            if (part.providerMetadata) {
              metadata.set(part.toolCallId, part.providerMetadata)
              if (metadata.size > 256) metadata.delete(metadata.keys().next().value!)
            }
            yield { type: 'tool-call', toolCallId: part.toolCallId, toolName: part.toolName, args: part.input }
            break
          case 'finish-step': {
            const id = part.providerMetadata?.openai?.responseId
            if (typeof id === 'string' && id) responseId = id
            break
          }
          case 'finish': {
            if (state && responseId && (part.finishReason === 'stop' || part.finishReason === 'tool-calls')) {
              const content = calls.length ? [...(text ? [{ type: 'text', text }] : []), ...calls] : text
              state.previous = { id: responseId, prefix: [...history, { role: 'assistant', content }].map(message => JSON.stringify(message)),
                model: options.model, tools: options.tools, effort: options.effort }
            }
            const totalUsage = part.totalUsage as Record<string, unknown>
            const reasoningTokens = typeof totalUsage.reasoningTokens === 'number' && totalUsage.reasoningTokens > 0
              ? { reasoningTokens: totalUsage.reasoningTokens }
              : {}
            const details = totalUsage.inputTokenDetails as { cacheReadTokens?: number } | undefined
            const cached = totalUsage.cachedInputTokens ?? details?.cacheReadTokens
            yield { type: 'finish', finishReason: part.finishReason, usage: {
              promptTokens: part.totalUsage.inputTokens,
              completionTokens: part.totalUsage.outputTokens,
              // Note: reasoning tokens kept explicit for real-budget accounting — see .agents/notes/agent/history/context-efficiency.md
              ...reasoningTokens,
              ...(typeof cached === 'number' ? { cachedInputTokens: cached } : {}),
            } }
            break
          }
          case 'error': {
            const error = part.error as { data?: { error?: { code?: string } } } | undefined
            if (continuation && !progress && !(options.abortSignal as AbortSignal | undefined)?.aborted
              && error?.data?.error?.code === 'previous_response_not_found') {
              const full = await streamModel(options, state)
              yield* full.fullStream!
              return
            }
            yield { type: 'error', error: part.error }
            break
          }
        }
      }
    })(),
  }
}
