/**
 * The site's privacy statement, shown in the home page's contact panel and in the footer of other pages. Keep it
 * true to `lib/telemetry.ts` and `../../docs/analytics.md`: watch (self-hosted) is the only analytics.
 */
export const privacyNote =
  "No Google Analytics, no other third-party analytics and no analytics cookies. This site counts page views, clicks, " +
  "errors and load speed with its own first-party analytics, run by Khanh Duy on his own hardware. It uses an " +
  "anonymous id kept in this tab's sessionStorage (gone when the tab closes), stores no IP address, does no " +
  "cross-site tracking, respects Do Not Track and Global Privacy Control, and shares nothing. Arriving from another " +
  "site or a tagged link sets two first-party cookies (first_touch, last_touch, up to 90 days) that only record " +
  "which site or link brought you here; they are not shared.";
