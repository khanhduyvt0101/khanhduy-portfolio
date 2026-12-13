import type { Breadcrumb, Client } from "../core/client.js";
import type { Item, SendResult } from "../core/transport.js";
export declare const CHANNEL = "watch:batch";
export declare const ENABLED_CHANNEL = "watch:enabled";
/** sendSync: main answers with the sender's ElectronContext (window id, webContents id, versions) + main's service */
export declare const INFO_CHANNEL = "watch:info";
export type ElectronContext = {
    process_type: string;
    window_id?: number | null;
    web_contents_id?: number;
    url?: string;
    electron?: string;
    chrome?: string;
    node?: string;
    [k: string]: unknown;
};
export type Bridge = {
    send(body: string): void;
    enabled(): boolean;
    info?(): ElectronContext | null;
};
type IpcRenderer = {
    send(ch: string, ...a: unknown[]): void;
    sendSync(ch: string, ...a: unknown[]): unknown;
};
export declare function bridge(ipc: IpcRenderer): Bridge;
/** renderer transport: the batch body goes to main over IPC instead of HTTP */
export declare function ipcSender(b: Bridge | undefined): (body: string | Uint8Array) => Promise<SendResult>;
/** rrweb custom event (type 5) that tags a replay with the renderer it came from */
export declare function electronReplayEvent(ctx: ElectronContext | null | undefined, t?: number): {
    type: number;
    timestamp: number;
    data: {
        tag: string;
        payload: {
            process_type: string;
            window_id: number | null;
            web_contents_id: number | null;
        };
    };
};
export declare const MAX_REPLAY_ITEM = 900000;
export declare function splitReplay(it: Item, max?: number): Item[];
export type ReceiveMeta = {
    /** contexts.electron for renderer errors (window/webContents ids, url, versions) */
    context?: ElectronContext;
    /** main-process breadcrumbs merged into renderer errors (category prefixed "electron.") */
    breadcrumbs?: Breadcrumb[];
    maxBreadcrumbs?: number;
};
/** renderer crumbs + main crumbs (category prefixed "electron."), by timestamp, newest `max` kept */
export declare function mergeCrumbs(own: unknown, main?: Breadcrumb[], max?: number): Breadcrumb[];
export declare const RENDERER_TAGS: Record<string, string>;
/** main: accept a renderer batch, fill release/environment, enqueue on the main client. Returns accepted count */
export declare function receive(client: Client | undefined, body: unknown, extraTags?: Record<string, string>, meta?: ReceiveMeta): number;
export {};
