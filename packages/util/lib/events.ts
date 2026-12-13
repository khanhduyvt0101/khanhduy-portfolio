/**
 * The event catalogue of this product: every event the website may track, with its properties.
 * Add an event here first; `track` is typed from it, so a wrong name or property fails typecheck.
 * Names: object_action, past tense, snake_case. No personal data and no free text in properties
 * (kit/core/docs/standards/tracking.md). `CoreEvents` are the names shared by every platform; do not rename them.
 * Page views (`page_viewed`) are sent by the watch browser SDK itself. Link clicks: website `lib/link-events.ts`.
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
  /**
   * A visitor opened one of the owner's products or a project he helped build (GA4 `select_content` before).
   * `item_id`: product slug (`lofihood`); `placement`: where the link sits on the page.
   */
  product_link_clicked: {
    item_id: string;
    content_type: "owner_product" | "developer_project";
    placement: "owner_showcase" | "developer_showcase" | "footer";
  };
  /** A visitor clicked the email or LinkedIn link (GA4 `contact_click` before). Intent only, not a message sent. */
  contact_link_clicked: {
    method: "email" | "linkedin";
    placement: "contact" | "footer";
  };
}
