/** Public values the root loader hands to the browser. Nothing here may be a secret. */
export interface PublicConfig {
  apiUrl: string;
  environment: string;
  release: string;
  /** watch ingest (public, write-only key); null when telemetry is off. */
  watch: { key: string; host: string } | null;
}
