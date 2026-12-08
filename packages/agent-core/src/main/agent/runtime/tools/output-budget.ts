/**
 * Output token budgets for workspace tools.
 *
 * Every read/search/list/overview output reports `estimatedTokens` so the
 * model can plan follow-up calls; an explicit `maxTokens` further truncates
 * the variable-length portion (lines, matches, entries) with the original
 * counts and a narrowing hint. The estimator mirrors
 * `estimateContextTokens` in chat-core (ASCII ≈ 4 chars/token, non-ASCII ≈
 * 1 char/token, conservative); agent-core keeps a local copy because it must
 * not depend on chat-core.
 */

// Note: bounded outputs carry token counts and narrowing guidance — see .agents/notes/agent/history/read-paging-token-amplification.md
/** Default budget only documents the output scale; tools enforce their own page caps unless the caller passes maxTokens. */
export const DEFAULT_OUTPUT_TOKEN_BUDGET = 10_000
export const MAX_OUTPUT_TOKEN_BUDGET = 100_000

export function estimateOutputTokens(value: string): number {
  const nonAscii = value.match(/[^\x00-\x7f]/gu)?.length ?? 0
  return Math.ceil((value.length - nonAscii) / 4 + nonAscii)
}

export function parseOutputTokenBudget(value: unknown, toolName: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_OUTPUT_TOKEN_BUDGET) {
    throw new Error(`${toolName} maxTokens must be an integer between 1 and ${MAX_OUTPUT_TOKEN_BUDGET}`)
  }
  return value
}

/** Drop trailing items until the joined text fits the budget; keeps at least one item. */
export function fitItemsToBudget<T>(items: T[], toText: (item: T) => string, maxTokens: number): { items: T[]; truncated: boolean } {
  let quarters = 0
  let end = 0
  for (const item of items) {
    const text = toText(item)
    const nonAscii = text.match(/[^\x00-\x7f]/gu)?.length ?? 0
    const next = quarters + Number(end > 0) + text.length + 3 * nonAscii
    if (end && next > maxTokens * 4) break
    quarters = next
    end += 1
  }
  return { items: items.slice(0, end), truncated: end < items.length }
}

// Note: opencode-style global text cap for model-facing values — see .agents/notes/agent/history/opencode-token-parity.md
// Structured runtime outputs stay complete in details/traces/UI; only the
// text the model re-reads every turn is capped here. Matches opencode
// Truncate (2000 lines / 50KB): overflows name a narrower re-query instead
// of inviting a full re-read, so truncated bodies never silently re-enter
// context turn after turn.
/** Max model-facing text lines per tool result (opencode Truncate parity). */
export const MODEL_TEXT_MAX_LINES = 2000
/** Max model-facing text bytes per tool result (opencode Truncate parity). */
export const MODEL_TEXT_MAX_BYTES = 50 * 1024

/** Cap model-facing text head-first; the hint must name the narrower re-query. */
export function truncateModelText(text: string, hint: string, maxTokens = DEFAULT_OUTPUT_TOKEN_BUDGET): string {
  // Note: .agents/notes/agent/harness-reliability.md — reserve space for the notice and stop on a code-point boundary.
  const tokenCap = Math.max(1, Math.min(MAX_OUTPUT_TOKEN_BUDGET, Math.floor(maxTokens)))
  if (text.length < Math.min(tokenCap, MODEL_TEXT_MAX_BYTES / 3, MODEL_TEXT_MAX_LINES)) return text
  function prefix(value: string, bytes: number, quarters: number, lines: number): string {
    let end = 0
    for (const char of value) {
      bytes -= Buffer.byteLength(char)
      quarters -= char.charCodeAt(0) <= 127 ? 1 : 4 + char.length - 1
      if (char === '\n') lines -= 1
      if (bytes < 0 || quarters < 0 || lines < 1) break
      end += char.length
    }
    return value.slice(0, end)
  }
  const initial = prefix(text, MODEL_TEXT_MAX_BYTES, tokenCap * 4, MODEL_TEXT_MAX_LINES)
  if (initial.length === text.length) return text
  const notice = prefix('(Output truncated. ' + hint + ')', MODEL_TEXT_MAX_BYTES, tokenCap * 4, MODEL_TEXT_MAX_LINES)
  const remaining = tokenCap * 4 - estimateOutputTokens(notice) * 4 - 1
  if (remaining <= 0) return notice
  return prefix(initial, MODEL_TEXT_MAX_BYTES - Buffer.byteLength(notice) - 1, remaining,
    MODEL_TEXT_MAX_LINES - notice.split('\n').length) + '\n' + notice
}
