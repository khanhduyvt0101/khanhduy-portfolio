/**
 * The event catalogue of this product: every event the server and the website may track, with its properties.
 * Add an event here first; `track` in both packages is typed from it, so a wrong name or property fails typecheck.
 * Names: object_action, past tense, snake_case. No personal data and no free text in properties
 * (kit/core/docs/standards/tracking.md). `CoreEvents` are the names shared by every platform; do not rename them.
 */
import type { CoreEvents, TouchProps } from "@kit/watch/kit/events";

export interface Events extends CoreEvents {
  sign_in_link_requested: {};
  sign_in_link_failed: {};
  email_sent: { email_kind: string };
  email_failed: { email_kind: string };
  order_refunded: { order_id: string };
  /** An app install's first launch claimed where it came from (server `lib/attribution.ts`); `match` = how. */
  install_attributed: { platform: string; match: string } & TouchProps;
  /** A `/go/` link was followed (website `app/routes/go.ts`); `code` only for a short code `/go/<code>`. */
  link_clicked: {
    code?: string;
    utm_source: string;
    utm_medium?: string;
    utm_campaign?: string;
    utm_content?: string;
    path: string;
  };
  webhook_received: { provider: string; event_type: string };
  webhook_rejected: { provider: string; reason: "bad_signature" | "invalid_payload" };
  housekeeping_finished: { verifications: number; sessions: number };
  /** Example event of the oRPC router (`server/lib/router.ts`). */
  note_added: {};
}
