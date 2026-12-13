/**
 * The site's privacy statement, shown in the home page's contact panel and in the footer of other pages. Keep it
 * true to `lib/telemetry.ts` and `../../docs/analytics.md`: watch (self-hosted) is the only analytics.
 */
export const privacyNote =
  "No Google Analytics and no other third-party analytics. This site counts page views, clicks, errors and load " +
  "speed with its own first-party analytics, run by Khanh Duy on his own hardware. Each visit records the page " +
  "address, the referring site, the browser, operating system, device type and screen size, and an approximate " +
  "location (country, at most region and city) that Cloudflare derives from the connection; the IP address itself " +
  "is not stored. The anonymous id lives in this tab's sessionStorage (gone when the tab closes), not in a cookie. " +
  "There is no cross-site tracking and nothing is shared. Arriving from another site or a tagged link sets two " +
  "first-party cookies (first_touch, last_touch, up to 90 days) that only record which site or link brought you " +
  "here. Do Not Track and Global Privacy Control turn the analytics and these cookies off.";
