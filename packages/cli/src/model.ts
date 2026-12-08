/**
 * @file Local model transport for the janus CLI.
 * OpenAI-compatible endpoint (`JANUS_BASE_URL`, default api.openai.com)
 * via `@ai-sdk/openai` and the reasoning-capable CLI stream adapter.
 * Construction is lazy: no network happens here.
 */
import { createOpenAI } from '@ai-sdk/openai'

export interface ChatModelConfig {
  baseURL: string
  protocol?: 'responses' | 'chat-completions'
  apiKey: string
  modelId: string
}

export function resolveProtocol(baseURL: string, configured?: ChatModelConfig['protocol']) {
  return configured ?? (new URL(baseURL).hostname === 'api.openai.com' ? 'responses' : 'chat-completions')
}

/** Opaque handle for `ChatTurnPorts.model.resolve().model`. */
export function createChatModel(config: ChatModelConfig): unknown {
  const provider = createOpenAI({ baseURL: config.baseURL, apiKey: config.apiKey })
  const protocol = resolveProtocol(config.baseURL, config.protocol)
  return protocol === 'responses' ? provider.responses(config.modelId) : provider.chat(config.modelId)
}
