import type { MetricWithAttribution } from "web-vitals/attribution";
import { type Dict } from "../core/util.js";
import type { ModuleHost, WebVitalsOptions } from "./index.js";
export declare const VITALS: readonly ["LCP", "INP", "CLS", "FCP", "TTFB"];
type Name = (typeof VITALS)[number];
type Reporter = (cb: (m: MetricWithAttribution) => void, opts?: {
    reportAllChanges?: boolean;
}) => void;
export type VitalsLib = Record<`on${Name}`, Reporter>;
/** the attribution fields worth keeping (selectors, urls, phases); entries and DOM nodes are dropped */
export declare function compactAttribution(m: MetricWithAttribution): Dict;
/** start collecting; returns {flush, stop}. `lib` is injectable for tests. */
export declare function startVitals(host: ModuleHost, o?: WebVitalsOptions, lib?: VitalsLib, rnd?: () => number): {
    flush: () => void;
    stop(): void;
};
export {};
