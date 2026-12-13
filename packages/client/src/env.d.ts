/// <reference types="vite/client" />

declare const __APP_RELEASE__: string;

interface ImportMetaEnv {
  /** Public, write-only watch ingest key and host; set for production builds only. */
  readonly VITE_WATCH_KEY?: string;
  readonly VITE_WATCH_HOST?: string;
}
