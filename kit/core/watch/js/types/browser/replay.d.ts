import type { BrowserWatch, ReplayOptions } from "./index.js";
/** true for inputs that must never be recorded in clear: passwords, OTP/2FA codes, card fields, [data-watch-mask] */
export declare function isSensitiveInput(el: unknown, extraSelector?: string): boolean;
type RecordFn = ((o: Record<string, unknown>) => (() => void) | undefined) & {
    takeFullSnapshot?: (isCheckout?: boolean) => void;
};
export declare function startReplay(w: BrowserWatch, o?: ReplayOptions, load?: () => Promise<{
    record: RecordFn;
}>): {
    flush: () => void;
    stop(): void;
};
export {};
