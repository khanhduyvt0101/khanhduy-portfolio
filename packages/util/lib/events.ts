/**
 * The event catalogue of this product: every event the website may track, with its properties.
 * Add an event here first; `track` is typed from it, so a wrong name or property fails typecheck.
 * Names: object_action, past tense, snake_case. No personal data and no free text in properties
 * (kit/core/docs/standards/tracking.md). `CoreEvents` are the names shared by every platform; do not rename them.
 * The portfolio's GA4 events (select_content, contact_click) are not watch events: website `lib/analytics-config.ts`.
 */
import type { CoreEvents } from "@kit/watch/kit/events";

export interface Events extends CoreEvents {
  /** A `/go/` link was followed (website `app/routes/go.ts`); `code` only for a short code `/go/<code>`. */
  link_clicked: {
    code?: string;
    utm_source: string;
    utm_medium?: string;
    utm_campaign?: string;
    utm_content?: string;
    path: string;
  };
}
