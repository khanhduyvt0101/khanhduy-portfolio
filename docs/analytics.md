# Website analytics

The site's only analytics is the kit's self-hosted **watch** service, run by the owner on his own hardware. There is
no Google Analytics / GA4 / Tag Manager, PostHog, Cloudflare Web Analytics or any other third-party analytics, and
none may be added (owner order, 2026-12-13). Rules: `kit/core/docs/standards/tracking.md`.

## What is sent

- Page views (`$pageview`, the core `page_viewed`), clicks (SDK autocapture and heatmaps), browser errors and web
  vitals, from the watch browser SDK started in `packages/website/lib/telemetry.ts` (`components/watch-init.tsx`).
- `product_link_clicked` (`item_id`, `content_type=owner_product|developer_project`,
  `placement=owner_showcase|developer_showcase|footer`) and `contact_link_clicked` (`method=email|linkedin`,
  `placement=contact|footer`): `lib/link-events.ts`, catalogue `packages/util/lib/events.ts`. A link counts only when
  its `data-analytics-cta` key and its literal href both match an entry; no URL, mail address or link text is put in
  these events. They replace the GA4 `select_content` and `contact_click` events; the GA4 history stays in the GA4
  property (not deleted).
- `link_clicked` from the Worker on `/go/` links (`app/routes/go.ts`), and server errors (`workers/app.ts`).

## Privacy (owner decision 2026-12-14: no privacy paragraph is shown on the site; these are the facts behind it)

- The analytics id is in no cookie and nothing is in localStorage: the SDK runs with `persistence: "sessionStorage"`,
  so the anonymous id lives in one tab and is gone when it closes. No consent banner is rendered. The only cookies
  are the two attribution cookies below.
- What watch keeps per event: page URL and referrer, browser/OS/device type and screen size (parsed user agent),
  approximate geo (country, region, city from Cloudflare's request headers; `services/watch` `enrich.ts` drops `$ip`).
  The privacy statement must name these.
- Do Not Track and Global Privacy Control turn all browser analytics off. Session replay is off.
- watch stores no IP address; no cross-site tracking; nothing is shared.
- Attribution: arriving from another site or a tagged link (`/go/`, UTM) sets the kit's two first-party cookies
  `first_touch` / `last_touch` (set by this site's Worker, up to 90 days, never shared; none with DNT/GPC).
- Sending happens only from production on `https://www.khanhduy.com` (previews, dev and tests send nothing).

## Configuration

- `WATCH_HOST` (ingest base URL, today `https://hub.khanhduy.com`) is a production var in
  `packages/website/wrangler.jsonc`.
- `WATCH_KEY` (write-only ingest key, public by design) is NOT committed (public repo): it stays empty in
  `wrangler.jsonc` and the deploy fills it from the deploy machine's `WATCH_KEY` environment variable
  (`scripts/lib/worker-config.ts`); a production deploy stops without it. With the key set, the deploy also needs
  `WATCH_URL` + `WATCH_TOKEN` (source maps) and uses `WATCH_READ_TOKEN` (rollout error check). On the owner's Mac mini:

  ```sh
  export WATCH_KEY="$(security find-generic-password -s watch-ingest-key-khanhduy-portfolio -w)" \
    WATCH_URL=https://hub.khanhduy.com \
    WATCH_TOKEN="$(security find-generic-password -s watch-ci-token -w)" \
    WATCH_READ_TOKEN="$(security find-generic-password -s watch-read-token -w)"
  ```

- The first-party ingest path `/k` (tracking.md rule 13) is wired in `workers/app.ts` but OFF (`WATCH_PROXY` empty):
  turn it on only after `WATCH_PROXY_SECRET` is set on both the Worker and watch.

## Reading the numbers

`POST https://hub.khanhduy.com/v1/sql` with `{"project":"khanhduy-portfolio","query":"..."}` and a watch read token,
or the hub UI. Never generate production events for QA: tests use the loopback fake ingest
(`packages/website/test/link-events.test.ts`).
