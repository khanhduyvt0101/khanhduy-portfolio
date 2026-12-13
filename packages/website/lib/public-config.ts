/** Public values the root loader hands to the browser. Nothing here may be a secret. */
export interface PublicConfig {
  environment: string;
  release: string;
  /** Origin this deployment calls canonical (production: https://www.khanhduy.com). */
  siteUrl: string;
  /** GA4 measurement id (public; production vars only). Empty = analytics off. */
  gaMeasurementId: string;
  /** watch ingest (public, write-only key); null when telemetry is off. */
  watch: { key: string; host: string } | null;
}
