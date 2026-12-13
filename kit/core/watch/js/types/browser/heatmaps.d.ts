import type { HeatmapOptions, ModuleHost } from "./index.js";
export type HeatmapPoint = {
    x: number;
    y: number;
    target_fixed: boolean;
    type: "click" | "rageclick" | "deadclick";
    scroll_y: number;
    selector?: string;
};
export declare const RAGE_CLICKS = 3, RAGE_MS = 1000, RAGE_PX = 30, DEAD_MS = 2500;
/** short CSS selector of the clicked element (closest actionable element), up to 3 levels, stopping at an id */
export declare function selectorOf(target: Element): string;
/** inside a position: fixed / sticky ancestor (its y is relative to the viewport, not the page) */
export declare function inFixed(el: Element | null): boolean;
/** start capturing; returns {flush, stop}. `deadMs` is injectable for tests. */
export declare function startHeatmaps(host: ModuleHost, o?: HeatmapOptions, deadMs?: number): {
    flush: () => void;
    stop(): void;
};
