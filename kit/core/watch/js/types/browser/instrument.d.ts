import type { Breadcrumb } from "../core/client.js";
export type ErrorCb = (err: unknown, mech: "onerror" | "onunhandledrejection", extra?: {
    url?: string;
    line?: number;
    col?: number;
    msg?: unknown;
}) => void;
export declare function globalHandlers(cb: ErrorCb): void;
export declare function consoleCrumbs(add: (b: Breadcrumb) => void): void;
export declare function fetchCrumbs(add: (b: Breadcrumb) => void, skip: (url: string) => boolean): void;
export declare function xhrCrumbs(add: (b: Breadcrumb) => void, skip: (url: string) => boolean): void;
export declare function onNavigate(cb: (from: string, to: string) => void): void;
export declare function navigationCrumbs(add: (b: Breadcrumb) => void): void;
export declare function describeEl(el: Element | null): string;
export declare function domCrumbs(add: (b: Breadcrumb) => void): void;
