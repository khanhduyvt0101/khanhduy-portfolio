import { type BrowserOptions } from "../browser/index.js";
import { type ElectronContext } from "./ipc.js";
/** the renderer's Electron context as main sees it (window id, webContents id, versions); null without the preload */
export declare const getElectronContext: () => ElectronContext | null;
export declare function init(o?: Partial<BrowserOptions>): import("./renderer.js").BrowserWatch;
export * from "../browser/index.js";
