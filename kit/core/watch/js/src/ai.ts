// Optional `ai` peer: this entry point alone loads it. No Node imports, so it also works in Workers.
import { wrapLanguageModel } from "ai"
import { captureAI, type AIClient, type AIProps } from "./core/ai.js"
import { uuidv7 } from "./core/util.js"
export { captureAI, scrubAI } from "./core/ai.js"
export type { AIProps } from "./core/ai.js"

type Obj = Record<string, any>
export type WatchAIOptions = Omit<AIProps, "kind"> & {
  /** Pass watch.ai, or a callback to it. Telemetry failures are swallowed; nothing is awaited. */
  capture?: (props: AIProps) => unknown
  watch?: { ai: { capture(props: AIProps): unknown } }
  client?: AIClient
}
// Deliberately structural: V2 (AI SDK 5), V3 (6), V4 (7) use the same middleware hooks but different usage types.
type Hook = { doGenerate(): PromiseLike<any>; doStream(): PromiseLike<any>; params: Obj; model: Obj }
const n = (...values: unknown[]) => { for (const v of values) if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, v); return undefined }
export function aiUsage(u: Obj = {}, metadata: Obj = {}) {
  return {
    inputTokens: n(u.inputTokens?.total, u.inputTokens, u.promptTokens),
    outputTokens: n(u.outputTokens?.total, u.outputTokens, u.completionTokens),
    cacheReadTokens: n(u.inputTokens?.cacheRead, u.inputTokens?.cacheReadTokens, u.cachedInputTokens, u.inputTokenDetails?.cacheReadTokens, u.inputTokensDetails?.cachedTokens),
    cacheWriteTokens: n(u.inputTokens?.cacheWrite, u.inputTokens?.cacheWriteTokens, u.inputTokenDetails?.cacheWriteTokens, metadata.anthropic?.cacheCreationInputTokens, metadata.anthropic?.usage?.cache_creation_input_tokens),
    reasoningTokens: n(u.outputTokens?.reasoning, u.reasoningTokens, u.outputTokenDetails?.reasoningTokens, u.outputTokensDetails?.reasoningTokens),
  }
}
export function watchAIMiddleware(opts: WatchAIOptions) {
  const begin = (h: Hook, stream: boolean) => {
    const started = performance.now(), spanId = opts.spanId ?? uuidv7(), traceId = opts.traceId ?? uuidv7()
    let sent = false
    return (result: Obj = {}, error?: unknown, ttft?: number) => {
      if (sent) return
      sent = true
      try {
        const p: AIProps = { ...opts, traceId, spanId, kind: "generation", model: opts.model ?? h.model.modelId, provider: opts.provider ?? h.model.provider,
          input: h.params.prompt, output: result.content, ...aiUsage(result.usage, result.providerMetadata), latency: (performance.now() - started) / 1000, ttft,
          isError: error != null, error, properties: { ...opts.properties, $ai_stream: stream, $ai_temperature: h.params.temperature,
            $ai_max_tokens: h.params.maxOutputTokens, $ai_finish_reason: result.finishReason?.unified ?? result.finishReason } }
        const r = opts.capture ? opts.capture(p) : opts.watch ? opts.watch.ai.capture(p) : captureAI(opts.client, p)
        // A hostile/async telemetry callback must never produce an unhandled rejection.
        if (r && typeof (r as Promise<unknown>).then === "function") Promise.resolve(r).catch(() => {})
      } catch { /* telemetry must never affect the application */ }
    }
  }
  return {
    specificationVersion: "v2" as const,
    async wrapGenerate(h: Hook) {
      const finish = begin(h, false)
      try { const r = await h.doGenerate(); finish(r); return r } catch (e) { finish({}, e); throw e }
    },
    async wrapStream(h: Hook) {
      const finish = begin(h, true), started = performance.now()
      try {
        const r = await h.doStream()
        let ttft: number | undefined, usage: Obj = {}, providerMetadata: Obj = {}, finishReason: unknown, error: unknown
        const content: Obj[] = []
        // Capture is opt-in: never accumulate prompt/completion text in privacy mode.
        const keep = opts.captureContent === true && !opts.privacyMode
        let chars = 0
        const stream = r.stream.pipeThrough(new TransformStream({
          transform(chunk: Obj, controller) {
            if (ttft == null && ["text-delta", "reasoning-delta", "tool-call"].includes(chunk.type)) ttft = (performance.now() - started) / 1000
            if (chunk.type === "finish") { usage = chunk.usage ?? {}; finishReason = chunk.finishReason; providerMetadata = chunk.providerMetadata ?? {} }
            if (chunk.type === "error") error = chunk.error ?? "stream error"
            if (keep && chars < 40_000 && chunk.type === "text-delta") { const text = chunk.delta ?? chunk.textDelta ?? ""; chars += text.length; content.push({ type: "text", text }) }
            controller.enqueue(chunk)
          },
          flush() { finish({ usage, finishReason, content, providerMetadata }, error, ttft) },
        }))
        // Observe rejected reads too (TransformStream flush is NOT invoked when the source errors).
        const reader = stream.getReader()
        return { ...r, stream: new ReadableStream({
          async pull(c) { try { const x = await reader.read(); if (x.done) c.close(); else c.enqueue(x.value) } catch (e) { finish({ usage, finishReason }, e, ttft); c.error(e) } },
          async cancel(reason) { finish({ usage, finishReason }, reason ?? "stream cancelled", ttft); await reader.cancel(reason) },
        }) }
      } catch (e) { finish({}, e); throw e }
    },
  }
}
/** Uses the installed AI SDK's wrapLanguageModel (optional peer >=5); preserve the model's structural type. */
export function withWatchAI<T extends Parameters<typeof wrapLanguageModel>[0]["model"]>(model: T, opts: WatchAIOptions): T {
  return wrapLanguageModel({ model, middleware: watchAIMiddleware(opts) }) as T
}
