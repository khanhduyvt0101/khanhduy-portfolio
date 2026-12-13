import * as node from "../node.js";
import { type ElectronContext } from "./ipc.js";
export type ElectronOptions = node.NodeOptions & {
    crashReporter?: boolean;
    productName?: string;
    distinctId?: string;
    /** app / window / webContents lifecycle breadcrumbs. Default true */
    lifecycleBreadcrumbs?: boolean;
    /** main breadcrumbs merged into each renderer error. Default 30 (0 = off) */
    mainBreadcrumbsInRenderer?: number;
    /** hold app quit (will-quit) until queued items are sent, up to shutdownTimeout. Default true */
    flushOnQuit?: boolean;
};
type WebContents = {
    id: number;
    getURL?(): string;
    on?(ev: string, fn: (...a: never[]) => void): unknown;
};
type Ev = {
    returnValue?: unknown;
    sender?: WebContents;
    preventDefault?(): void;
};
type Emitter = {
    on(ev: string, fn: (...a: never[]) => void): unknown;
};
export type ElectronDeps = {
    crashReporter?: {
        start(o: Record<string, unknown>): void;
        addExtraParameter?(k: string, v: string): void;
        setUploadToServer?(on: boolean): void;
    };
    ipcMain?: {
        on(ch: string, fn: (e: Ev, ...a: unknown[]) => void): void;
    };
    app?: Emitter & {
        quit?(): void;
        isReady?(): boolean;
    };
    BrowserWindow?: {
        fromWebContents?(wc: unknown): {
            id: number;
        } | null | undefined;
    };
};
export declare const minidumpUrl: (host: string, key: string) => string;
export declare const mainContext: () => ElectronContext;
/** contexts.electron for an IPC sender (a renderer's webContents) */
export declare function senderContext(e: Ev | undefined): ElectronContext;
/** call before app "ready" (crashReporter must start early) */
export declare function init(o: ElectronOptions, d?: ElectronDeps): import("../core/client.js").Client;
export declare function setEnabled(on: boolean): void;
/** user id for minidumps too */
export declare function setUser(u: node.User | null): void;
export declare const getClient: () => import("../core/client.js").Client | undefined;
export { addAttachment, addBreadcrumb, alias, capture, captureException, captureMessage, close, flush, getCurrentScope, getGlobalScope, getIsolationScope, groupIdentify, identify, setContext, setTag, setTags, withIsolationScope, withScope, } from "../node.js";
