import { wrapLanguageModel } from "ai";
import { type AIClient, type AIProps } from "./core/ai.js";
export { captureAI, scrubAI } from "./core/ai.js";
export type { AIProps } from "./core/ai.js";
type Obj = Record<string, any>;
export type WatchAIOptions = Omit<AIProps, "kind"> & {
    /** Pass watch.ai, or a callback to it. Telemetry failures are swallowed; nothing is awaited. */
    capture?: (props: AIProps) => unknown;
    watch?: {
        ai: {
            capture(props: AIProps): unknown;
        };
    };
    client?: AIClient;
};
type Hook = {
    doGenerate(): PromiseLike<any>;
    doStream(): PromiseLike<any>;
    params: Obj;
    model: Obj;
};
export declare function aiUsage(u?: Obj, metadata?: Obj): {
    inputTokens: number | undefined;
    outputTokens: number | undefined;
    cacheReadTokens: number | undefined;
    cacheWriteTokens: number | undefined;
    reasoningTokens: number | undefined;
};
export declare function watchAIMiddleware(opts: WatchAIOptions): {
    specificationVersion: "v2";
    wrapGenerate(h: Hook): Promise<any>;
    wrapStream(h: Hook): Promise<any>;
};
/** Uses the installed AI SDK's wrapLanguageModel (optional peer >=5); preserve the model's structural type. */
export declare function withWatchAI<T extends Parameters<typeof wrapLanguageModel>[0]["model"]>(model: T, opts: WatchAIOptions): T;
