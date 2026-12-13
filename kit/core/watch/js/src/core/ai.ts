// PostHog MIT LLM event schema; content is opt-in and scrubbed before enqueueing.
import type { Client } from "./client.js"
import { uuidv7 } from "./util.js"

export type AIProps = {
  kind?: "generation" | "span" | "trace" | "embedding"
  traceId?: string; spanId?: string; parentId?: string; distinctId?: string; sessionId?: string
  name?: string; model?: string; provider?: string
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number
  latency?: number; ttft?: number; cost?: number; isError?: boolean; error?: unknown; httpStatus?: number
  input?: unknown; output?: unknown; captureContent?: boolean; privacyMode?: boolean
  redact?: (value: unknown) => unknown
  properties?: Record<string, unknown>
}
export type AIClient = Pick<Client, "base" | "enqueue">
export function scrubAI(value: unknown): unknown {
  // Serialization also bounds payload size and avoids retaining application objects.
  const text = JSON.stringify(value, (k, v) => /^(authorization|password|secret|api[_-]?key|token)$/i.test(k) ? "[secret]" : v)
  if (text == null) return null
  const clean = text.replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "[email]")
    .replace(/\b(?:sk-(?:ant-|proj-)?[\w-]{12,}|gh[pousr]_[\w]{20,}|AKIA[A-Z0-9]{16})/g, "[secret]")
    .replace(/\bBearer\s+[\w.\-+=/]{8,}/gi, "Bearer [secret]")
  return clean.length > 40_000 ? "[content exceeds 40k characters]" : JSON.parse(clean)
}
/** Never throws (including redactor/getter/serialization failures). Latency/TTFT are SECONDS. */
export function captureAI(client: AIClient | null | undefined, o: AIProps): string | undefined {
  try {
    if (!client) return
    const item = client.base("event")
    const p: Record<string, unknown> = { ...o.properties }
    // Privacy cannot be bypassed via arbitrary properties.
    for (const k of ["$ai_input", "$ai_output", "$ai_output_choices", "$ai_input_state", "$ai_output_state"]) delete p[k]
    const fields: Record<string, unknown> = {
      trace_id: o.traceId ?? uuidv7(), span_id: o.spanId ?? uuidv7(), parent_id: o.parentId, session_id: o.sessionId,
      span_name: o.name, model: o.model, provider: o.provider,
      input_tokens: o.inputTokens, output_tokens: o.outputTokens, cache_read_input_tokens: o.cacheReadTokens,
      cache_creation_input_tokens: o.cacheWriteTokens, reasoning_tokens: o.reasoningTokens,
      latency: o.latency, time_to_first_token: o.ttft, total_cost_usd: o.cost,
      is_error: o.isError, error: o.error == null ? undefined : scrubAI(o.error instanceof Error ? o.error.message : String(o.error)), http_status: o.httpStatus,
    }
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) p[`$ai_${k}`] = v
    if (o.captureContent === true && !o.privacyMode) {
      const clean = (v: unknown) => scrubAI(o.redact ? o.redact(v) : v)
      if (o.input !== undefined) p.$ai_input = clean(o.input)
      if (o.output !== undefined) p.$ai_output_choices = clean(o.output)
    }
    item.name = `$ai_${o.kind ?? "generation"}`
    item.props = p
    if (o.distinctId != null) item.distinct_id = o.distinctId
    client.enqueue(item)
    return item.uuid as string
  } catch { return undefined }
}
