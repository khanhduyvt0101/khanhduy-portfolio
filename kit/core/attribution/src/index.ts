/**
 * Kit core module `attribution` (kit/core/attribution): one copy for every product, web pack or not. Import it
 * (`kit/core/attribution/src/index.ts`) instead of copying; pure TypeScript, no imports, runs in browsers, Workers,
 * Bun and Node.
 *
 * Attribution (kit/core/docs/standards/tracking.md rule 11): where a person came from, kept from the first visit to
 * sign-up, install and purchase. Two touches, each in one first-party cookie on the product's domain (shared with the
 * app and API hosts): `first_touch` (never overwritten, the first touch wins) and `last_touch` (replaced by every new
 * tagged visit or outside referrer). Set by the website only while tracking is allowed (`website/lib/telemetry.ts`).
 * Coming back from a payment, checkout or sign-in page (`RETURN_HOSTS`) or from the product's own hosts is never a
 * new touch: the visitor is finishing a journey that already has its source.
 *
 * A touch holds short codes (channel, medium, campaign, content = post id, term, ref code), the outside referrer's
 * host and path, the landing path (never a query), the ad click id's type and, for the server only, its value. No
 * personal data. Events carry `first_touch_<field>` / `last_touch_<field>` (`touchProps`); checkout metadata carries
 * the same keys plus the click id values (`touchMetadata`), so the payment webhook stores the touches on the order.
 *
 * Safari (ITP) keeps a cookie written by page script for 7 days at most, so the website asks its own Worker to set
 * both touches as HttpOnly first-party cookies (`touchCookies`, route `POST /touch`): a server-set cookie on the
 * page's own host keeps its 90 days. Page script then never sees them (`document.cookie`), and cannot delete them:
 * opting out calls `DELETE /touch` (`clearTouchCookies`). Script cookies stay the fallback when the call fails.
 */

export const FIRST_TOUCH_COOKIE = "first_touch";
export const LAST_TOUCH_COOKIE = "last_touch";
export const FIRST_TOUCH_DAYS = 90;

/** One visit that brought the person. Every field optional; `channel` is set on every stored touch. */
export type Touch = {
  channel?: string;
  medium?: string;
  campaign?: string;
  /** utm_content: the post or variant id (`/go/<channel>/<campaign>/<content>`). */
  content?: string;
  term?: string;
  /** Affiliate or referral code (`ref`, `aff`, `via`). */
  ref?: string;
  /** Outside referrer as host + path, no query. */
  referrer?: string;
  /** Landing path on this site, no query. */
  landing?: string;
  /** Type of the ad click id (`gclid`, `fbclid`, ...). */
  click?: string;
  /** The click id itself: kept for the server (order row, ad conversion upload), never an event property. */
  clickId?: string;
  /** `1` when the visit came through this site's `/go/` link. */
  go?: string;
  /** Epoch seconds of the visit. */
  at?: number;
};

export type Touches = { first?: Touch; last?: Touch };

/** Fields copied to event properties (all but the click id value). */
export const TOUCH_FIELDS = [
  "channel",
  "medium",
  "campaign",
  "content",
  "term",
  "ref",
  "referrer",
  "landing",
  "click",
  "go",
  "at",
] as const;
type Field = (typeof TOUCH_FIELDS)[number];

/** Event properties of the touches: `first_touch_<field>` and `last_touch_<field>` (`*_at` in epoch seconds). */
export type TouchProps = { [K in `${"first" | "last"}_touch_${Field}`]?: K extends `${string}_at` ? number : string };
/** The first version's subset (first touch channel and campaign); every `TouchProps` is one. */
export type FirstTouch = Pick<TouchProps, "first_touch_channel" | "first_touch_campaign">;

/** Ad click id parameters and the channel each one names when the link has no `utm_source`. */
export const CLICK_IDS: Record<string, string> = {
  gclid: "google-ads",
  gbraid: "google-ads",
  wbraid: "google-ads",
  dclid: "google-ads",
  msclkid: "bing-ads",
  fbclid: "facebook",
  ttclid: "tiktok",
  twclid: "x",
  li_fat_id: "linkedin",
  rdt_cid: "reddit",
  epik: "pinterest",
};
const REF_PARAMS = ["ref", "aff", "via"];

/** Lowercase short code: `[a-z0-9._-]`, at most 40 characters. */
export const touchCode = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

/** Lowercase path code: `[a-z0-9._/-]`, at most 80 characters (referrer host + path, landing path). */
const pathCode = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .slice(0, 80);

/**
 * Post / variant id code (`utm_content`): like `touchCode` but case kept and 80 characters, since platform ids are
 * case-sensitive (a video id lowercased no longer finds the post).
 */
export const contentCode = (value: string): string =>
  value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

/** Click id value: url-safe characters only, at most 100. */
const clickValue = (value: string): string => value.replace(/[^A-Za-z0-9._~-]/g, "").slice(0, 100);

const host = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
};

const ownHost = (h: string, ownDomain: string) => h === ownDomain || h.endsWith(`.${ownDomain}`);

/** True when host `h` is one of `hosts` or a subdomain of one (`www.` already stripped from `h`). */
const inHosts = (h: string, hosts: readonly string[]) =>
  hosts.some((d) => {
    const x = d
      .trim()
      .toLowerCase()
      .replace(/^\.+|^www\./g, "");
    return x !== "" && (h === x || h.endsWith(`.${x}`));
  });

/**
 * Hosts a visitor comes back from inside the product's own flows: hosted checkouts and billing portals of payment
 * providers (with their sandboxes and 3-D Secure / wallet steps) and sign-in providers. A page reached from one of
 * them is the end of a journey whose source is already stored, never a new channel. A host here also matches its
 * subdomains (`paddle.com` covers `buy.paddle.com`). Replace or extend it with `returnHosts` (`[...RETURN_HOSTS, "x"]`).
 */
export const RETURN_HOSTS: readonly string[] = [
  "checkout.stripe.com",
  "billing.stripe.com",
  "buy.stripe.com",
  "invoice.stripe.com",
  "pay.stripe.com",
  "hooks.stripe.com",
  "paddle.com",
  "paddle.io",
  "lemonsqueezy.com",
  "pay.rev.cat",
  "paypal.com",
  "pay.google.com",
  "accounts.google.com",
  "appleid.apple.com",
];

/** Where `touchFrom` must not see a new channel. */
export type TouchOptions = {
  /** Return hosts: a referrer here gives no touch at all, tagged or not. Default `RETURN_HOSTS`. */
  returnHosts?: readonly string[] | undefined;
  /**
   * The product's hosts outside `ownDomain` (another domain for the app or docs, a preview host): a referrer here is
   * an own-site visit (no referral channel; a tagged landing still counts).
   */
  ownHosts?: readonly string[] | undefined;
};

/** True when `referrer` is a payment, checkout or sign-in page the visitor returns from (`RETURN_HOSTS` by default). */
export function isReturnReferrer(referrer: string, returnHosts: readonly string[] = RETURN_HOSTS): boolean {
  const h = host(referrer);
  return h !== "" && inHosts(h, returnHosts);
}

/**
 * The touch a landing page carries: `utm_source`, else a `ref` code, else the platform of an ad click id, else an
 * outside referrer's host (campaign `referral`). Own-domain referrers and direct visits carry none (`null`), so a
 * direct return visit never replaces the last touch. A visit coming back from a payment, checkout or sign-in page
 * (`opts.returnHosts`, default `RETURN_HOSTS`) carries none either, even when the return URL keeps the UTM tags:
 * paying is not a new acquisition, so the real source stays the last touch.
 */
export function touchFrom(
  url: string,
  referrer: string,
  ownDomain: string,
  now = Date.now(),
  opts: TouchOptions = {},
): Touch | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (isReturnReferrer(referrer, opts.returnHosts ?? RETURN_HOSTS)) return null;
  const q = (key: string) => parsed.searchParams.get(key)?.trim() || undefined;
  const clickKey = Object.keys(CLICK_IDS).find((k) => q(k));
  const refCode = REF_PARAMS.map(q).find(Boolean);
  const fromHost = host(referrer);
  const outside = fromHost !== "" && !ownHost(fromHost, ownDomain) && !inHosts(fromHost, opts.ownHosts ?? []);
  let channel = q("utm_source") ?? refCode ?? (clickKey ? CLICK_IDS[clickKey] : undefined);
  let campaign = q("utm_campaign");
  if (!channel && outside) {
    channel = fromHost;
    campaign = "referral";
  }
  const c = channel ? touchCode(channel) : "";
  if (!c) return null;
  const touch: Touch = { channel: c };
  const set = (key: Exclude<keyof Touch, "at">, value: string | undefined, code = touchCode) => {
    const v = value ? code(value) : "";
    if (v) touch[key] = v;
  };
  set("medium", q("utm_medium"));
  set("campaign", campaign);
  set("content", q("utm_content"), contentCode);
  set("term", q("utm_term"));
  set("ref", refCode);
  if (outside) {
    try {
      const r = new URL(referrer);
      set("referrer", `${fromHost}${r.pathname === "/" ? "" : r.pathname}`, pathCode);
    } catch {
      // unreachable: `host()` parsed the same string; a failure only loses the referrer path
    }
  }
  set("landing", parsed.pathname || "/", pathCode);
  if (clickKey) {
    touch.click = clickKey;
    set("clickId", q(clickKey), clickValue);
  }
  if (q("kgo") === "1") touch.go = "1";
  touch.at = Math.floor(now / 1000);
  return touch;
}

const COOKIE_KEYS: Record<string, keyof Touch> = {
  ch: "channel",
  md: "medium",
  cp: "campaign",
  ct: "content",
  tm: "term",
  ref: "ref",
  rf: "referrer",
  lp: "landing",
  ck: "click",
  cv: "clickId",
  go: "go",
  at: "at",
};

/** Cookie value of a touch: a url-encoded query string with short keys (`ch=youtube&cp=launch&at=...`). */
export function serializeTouch(touch: Touch): string {
  const out = new URLSearchParams();
  for (const [short, key] of Object.entries(COOKIE_KEYS)) {
    const v = touch[key];
    if (v !== undefined && v !== "") out.set(short, String(v));
  }
  return encodeURIComponent(out.toString());
}

/** Parses one cookie value (current format, or the first version's `channel|campaign`). */
export function parseTouch(raw: string | undefined): Touch | undefined {
  if (!raw) return undefined;
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  if (!value.includes("=")) {
    const [channel = "", campaign = ""] = value.split("|").map(touchCode);
    if (!channel) return undefined;
    return campaign ? { channel, campaign } : { channel };
  }
  const params = new URLSearchParams(value);
  const touch: Touch = {};
  for (const [short, key] of Object.entries(COOKIE_KEYS)) {
    const v = params.get(short);
    if (!v) continue;
    if (key === "at") {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) touch.at = Math.floor(n);
    } else if (key === "clickId") touch.clickId = clickValue(v);
    else if (key === "referrer" || key === "landing") touch[key] = pathCode(v);
    else if (key === "content") touch.content = contentCode(v);
    else touch[key] = touchCode(v);
  }
  return touch.channel ? touch : undefined;
}

const cookieValue = (cookieHeader: string | null | undefined, name: string) =>
  (cookieHeader ?? "")
    .split(/;\s*/)
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);

/** Names of the two touch cookies; a site that already has its own (e.g. `xx_ft` / `xx_lt`) passes them. */
export type TouchCookieNames = { first: string; last: string };
const DEFAULT_NAMES: TouchCookieNames = { first: FIRST_TOUCH_COOKIE, last: LAST_TOUCH_COOKIE };

/** Both touches in a `Cookie` header. A first touch alone also counts as the last. */
export function readTouches(cookieHeader: string | null | undefined, names: TouchCookieNames = DEFAULT_NAMES): Touches {
  const first = parseTouch(cookieValue(cookieHeader, names.first));
  const last = parseTouch(cookieValue(cookieHeader, names.last)) ?? first;
  return { ...(first ? { first } : {}), ...(last ? { last } : {}) };
}

/** True when neither touch is known. */
export const noTouch = (t: Touches): boolean => !t.first && !t.last;

/** Event properties of both touches (no click id values). */
export function touchProps(touches: Touches): TouchProps {
  const out: Record<string, string | number> = {};
  for (const which of ["first", "last"] as const) {
    const t = touches[which];
    if (!t) continue;
    for (const f of TOUCH_FIELDS) {
      const v = t[f];
      if (v !== undefined && v !== "") out[`${which}_touch_${f}`] = v;
    }
  }
  return out as TouchProps;
}

/** The touches in a `Cookie` header as event properties (the first version's name; same as `touchProps(readTouches())`). */
export function readFirstTouch(cookieHeader: string | null | undefined): TouchProps {
  return touchProps(readTouches(cookieHeader));
}

/** Checkout metadata of both touches: the event keys as strings plus `<which>_touch_click_id`. */
export function touchMetadata(touches: Touches): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(touchProps(touches))) out[k] = String(v);
  for (const which of ["first", "last"] as const) {
    const id = touches[which]?.clickId;
    if (id) out[`${which}_touch_click_id`] = id;
  }
  return out;
}

/** The touches back from checkout metadata (or a JSON body using the same keys). Unknown keys are ignored. */
export function touchesFromMetadata(metadata: Record<string, unknown> | null | undefined): Touches {
  const out: Touches = {};
  for (const which of ["first", "last"] as const) {
    const t: Touch = {};
    for (const f of TOUCH_FIELDS) {
      const v = metadata?.[`${which}_touch_${f}`];
      if (v === undefined || v === null || v === "") continue;
      if (f === "at") {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) t.at = Math.floor(n);
      } else if (typeof v === "string") {
        const code =
          f === "referrer" || f === "landing" ? pathCode(v) : f === "content" ? contentCode(v) : touchCode(v);
        if (code) t[f] = code;
      }
    }
    const id = metadata?.[`${which}_touch_click_id`];
    if (typeof id === "string" && id) t.clickId = clickValue(id);
    if (t.channel) out[which] = t;
  }
  return out;
}

/*
 * Carrying the touch through redirects that leave the site (OAuth, magic link, checkout, app deep link): the browser
 * that comes back may have no touch cookies (another browser opened the mail link, an in-app browser, cookies cleared
 * on the provider's page). The touch rides along in the OAuth `state` (`withTouchState`) or in a URL parameter `kt`
 * (`withTouchParam`) and is restored on return (`splitTouchState`, `touchesFromUrl`, `restoreTouchCookies`). It is
 * attribution only, never proof of anything: no auth decision may read it, and the product's own state part (CSRF,
 * nonce) stays exactly what it was and is checked exactly as before.
 */

/** URL parameter that carries the touches (`?kt=<encodeTouches>`). */
export const TOUCH_PARAM = "kt";
/** Separator between an OAuth `state` and its carried touches (`<state>~kt.<encodeTouches>`). */
export const TOUCH_STATE_SEPARATOR = "~kt.";
/** Longest carried value (`encodeTouches`), so state and URLs stay well inside provider limits. */
export const MAX_CARRY_LENGTH = 700;
const CARRY_CHARS = /^[A-Za-z0-9_-]+$/;

const base64url = (ascii: string) => btoa(ascii).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64url = (value: string) => atob(value.replace(/-/g, "+").replace(/_/g, "/"));
const withoutClickId = (t: Touch | undefined): Touch | undefined => {
  if (!t) return undefined;
  const { clickId: _clickId, ...rest } = t;
  return rest;
};
/** The source codes of a touch only (no referrer, landing or click): the last fallback of `encodeTouches`. */
const sourceOnly = (t: Touch | undefined): Touch | undefined => {
  if (!t) return undefined;
  const { clickId: _c, click: _k, referrer: _r, landing: _l, ...rest } = t;
  return rest;
};
const touchesOnly = (first: Touch | undefined, last: Touch | undefined): Touches => ({
  ...(first?.channel ? { first } : {}),
  ...(last?.channel ? { last } : {}),
});

/**
 * The touches as one url- and state-safe value: base64url of `f=<serializeTouch(first)>&l=<serializeTouch(last)>`
 * (each part url-encoded once more). `""` when there is no touch. At most `MAX_CARRY_LENGTH` characters: when longer,
 * the last touch is dropped first, then the click id value, then referrer, landing and click type (source codes
 * kept); `""` if it still does not fit.
 */
export function encodeTouches(t: Touches): string {
  const candidates: Touches[] = [
    touchesOnly(t.first, t.last),
    touchesOnly(t.first, t.first ? undefined : t.last),
    touchesOnly(withoutClickId(t.first), t.first ? undefined : withoutClickId(t.last)),
    touchesOnly(sourceOnly(t.first), t.first ? undefined : sourceOnly(t.last)),
  ];
  for (const c of candidates) {
    if (noTouch(c)) return "";
    const parts: string[] = [];
    if (c.first) parts.push(`f=${encodeURIComponent(serializeTouch(c.first))}`);
    if (c.last) parts.push(`l=${encodeURIComponent(serializeTouch(c.last))}`);
    const value = base64url(parts.join("&"));
    if (value.length <= MAX_CARRY_LENGTH) return value;
  }
  return "";
}

/** The touches of an `encodeTouches` value, each validated by `parseTouch`. Never throws: junk gives `{}`. */
export function decodeTouches(value: string | null | undefined): Touches {
  if (!value || value.length > MAX_CARRY_LENGTH || !CARRY_CHARS.test(value)) return {};
  try {
    const params = new URLSearchParams(fromBase64url(value));
    for (const key of params.keys()) if (key !== "f" && key !== "l") return {};
    return touchesOnly(parseTouch(params.get("f") ?? undefined), parseTouch(params.get("l") ?? undefined));
  } catch {
    return {};
  }
}

/** An OAuth `state` with the touches appended (`<state>~kt.<value>`); the state itself when there is no touch. */
export function withTouchState(state: string, t: Touches): string {
  const value = encodeTouches(t);
  return value ? `${state}${TOUCH_STATE_SEPARATOR}${value}` : state;
}

/**
 * The inverse of `withTouchState`: the original state, byte for byte, and the carried touches (`{}` when none or
 * junk). A state without the separator comes back unchanged. Verify the returned `state` exactly as before.
 */
export function splitTouchState(state: string): { state: string; touches: Touches } {
  const at = state.lastIndexOf(TOUCH_STATE_SEPARATOR);
  if (at < 0) return { state, touches: {} };
  const value = state.slice(at + TOUCH_STATE_SEPARATOR.length);
  if (value !== "" && !CARRY_CHARS.test(value)) return { state, touches: {} };
  return { state: state.slice(0, at), touches: decodeTouches(value) };
}

const RELATIVE_BASE = "https://relative.invalid";
/** Edits the query of an absolute or a relative URL and gives it back in the same form. */
function editQuery(url: string, edit: (params: URLSearchParams) => void): string {
  let parsed: URL;
  let absolute = true;
  try {
    parsed = new URL(url);
  } catch {
    try {
      parsed = new URL(url, RELATIVE_BASE);
      absolute = false;
    } catch {
      return url;
    }
  }
  edit(parsed.searchParams);
  return absolute ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** `url` with the touches in the `kt` parameter (magic link `callbackURL`, checkout `success_url`, app deep link). */
export function withTouchParam(url: string, t: Touches): string {
  const value = encodeTouches(t);
  return value ? editQuery(url, (p) => p.set(TOUCH_PARAM, value)) : url;
}

/** `url` without the `kt` parameter (before redirecting the visitor on). */
export function withoutTouchParam(url: string): string {
  return url.includes(`${TOUCH_PARAM}=`) ? editQuery(url, (p) => p.delete(TOUCH_PARAM)) : url;
}

/** The touches carried in a URL's `kt` parameter (`{}` when none or junk). Relative URLs are read too. */
export function touchesFromUrl(url: string | URL): Touches {
  try {
    const parsed = typeof url === "string" ? new URL(url, RELATIVE_BASE) : url;
    return decodeTouches(parsed.searchParams.get(TOUCH_PARAM));
  } catch {
    return {};
  }
}

/** Field-wise merge: each touch from `primary`, else from `fallback` (cookies first, carried touches second). */
export function mergeTouches(primary: Touches, fallback: Touches): Touches {
  return touchesOnly(primary.first ?? fallback.first, primary.last ?? fallback.last);
}

/**
 * `Set-Cookie` values that put carried touches back after a redirect: only for a touch cookie that is MISSING from
 * `cookieHeader` (a first touch already there is never overwritten, nor is a last touch), with the same attributes
 * as `touchCookies`. Nothing when `allowed` is false (opt-out, Do Not Track, Global Privacy Control).
 */
export function restoreTouchCookies(
  cookieHeader: string | null | undefined,
  t: Touches,
  opts: {
    /** the request's `Host` (cookies go on the product domain on its own hosts) */
    host: string;
    ownDomain: string;
    secure: boolean;
    /** whether tracking is allowed for this request: give the site's own rule, or `!declinedByHeaders(headers)` */
    allowed: boolean;
    names?: TouchCookieNames | undefined;
  },
): string[] {
  if (!opts.allowed) return [];
  const names = opts.names ?? DEFAULT_NAMES;
  const age = FIRST_TOUCH_DAYS * 86_400;
  const out: string[] = [];
  const first = t.first ?? t.last;
  const last = t.last ?? t.first;
  if (first?.channel && !parseTouch(cookieValue(cookieHeader, names.first)))
    out.push(touchCookie(names.first, serializeTouch(first), opts.host, opts.ownDomain, opts.secure, age));
  if (last?.channel && !parseTouch(cookieValue(cookieHeader, names.last)))
    out.push(touchCookie(names.last, serializeTouch(last), opts.host, opts.ownDomain, opts.secure, age));
  return out;
}

/** Channel of a `/go/` link whose channel segment has no usable character left after `touchCode`. */
export const GO_UNKNOWN_CHANNEL = "go";

/**
 * Channel names and their short aliases that a single-segment `/go/<segment>` link keeps as a channel, never as a
 * short code (`/go/yt` stays `utm_source=yt`). A site adds its own with `codes.channels`.
 */
export const GO_CHANNELS: readonly string[] = (
  "youtube yt facebook fb instagram ig tiktok tt x twitter threads bluesky bsky mastodon linkedin li " +
  "reddit pinterest snapchat telegram whatsapp discord hn producthunt ph indiehackers github medium " +
  "substack newsletter email mail blog google bing podcast video social bio qr link links ads"
).split(" ");

/** Default shape of a short code: one lowercase word of 3 to 16 letters (`/go/<code>`). */
export const GO_CODE_PATTERN = /^[a-z]{3,16}$/;

/** `codes` option of the `/go` handler. Every field optional; the defaults suit one code per short video. */
export type GoCodeOptions = {
  /** what a code must match (after `touchCode`); default `GO_CODE_PATTERN` */
  pattern?: RegExp;
  /** extra channel names kept as channels (on top of `GO_CHANNELS`) */
  channels?: readonly string[];
  /** `utm_source` of a code link (default `video`) */
  source?: string;
  /** `utm_medium` of a code link (default `social`) */
  medium?: string;
  /** `utm_campaign` of a code link (default `code`) */
  campaign?: string;
};

/** Properties of the `link_clicked` event of a `/go/` click (`onClick`); `code` only for a short code. */
export type LinkClick = {
  code?: string;
  utm_source: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  /** the `/go/...` path that was clicked (no query) */
  path: string;
};

/**
 * The short code of a single-segment `/go/<segment>` link, or `undefined` when the segment is a channel: a known
 * channel or alias (`GO_CHANNELS`, `codes.channels`), or a value that does not match the code pattern (kept as a
 * channel, as before codes existed). `codes: false`: always `undefined`.
 */
export function goCode(segment: string, codes: false | GoCodeOptions | undefined = {}): string | undefined {
  if (codes === false) return undefined;
  const code = touchCode(segment);
  if (!code || GO_CHANNELS.includes(code) || codes.channels?.some((c) => touchCode(c) === code)) return undefined;
  return (codes.pattern ?? GO_CODE_PATTERN).test(code) ? code : undefined;
}

/**
 * Target of a tracked link `/go/<channel>/<campaign>[/<content>]`: the page in `?to=` (a path on this site only,
 * else `/`) with `utm_source`, `utm_campaign`, `utm_content` (the post id) set, `utm_medium` / `utm_term` / `ref`
 * kept when given, and `kgo=1` so the touch records that it came through the tracked link. Any channel is kept as
 * its `touchCode` (no allow-list, never mapped to `other`); one with nothing left after that becomes
 * `GO_UNKNOWN_CHANNEL`, so a `/go/` visit is never a bare untagged page.
 */
export function goTarget(channel: string, campaign: string | undefined, content: string | undefined, search: string) {
  const query = new URLSearchParams(search);
  const to = query.get("to") ?? "/";
  const path = /^\/(?![/\\])/.test(to) ? to : "/";
  const target = new URL(path, "https://site.invalid");
  const set = (key: string, value: string | undefined, code = touchCode) => {
    const v = value ? code(value) : "";
    if (v) target.searchParams.set(key, v);
  };
  set("utm_source", touchCode(channel) || GO_UNKNOWN_CHANNEL);
  set("utm_medium", query.get("utm_medium") ?? undefined);
  set("utm_campaign", campaign);
  set("utm_content", content, contentCode);
  set("utm_term", query.get("utm_term") ?? undefined);
  set("ref", query.get("ref") ?? undefined);
  if (target.searchParams.has("utm_source")) target.searchParams.set("kgo", "1");
  return `${target.pathname}${target.search}${target.hash}`;
}

/** Domain attribute for a touch cookie set on `host`: the product's domain on its own hosts, none elsewhere. */
const domainAttr = (host: string, ownDomain: string): string =>
  ownHost(host.toLowerCase().replace(/:\d+$/, ""), ownDomain) ? `; Domain=${ownDomain}` : "";

const touchCookie = (name: string, value: string, host: string, ownDomain: string, secure: boolean, maxAge: number) =>
  `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}${domainAttr(host, ownDomain)}`;

/**
 * `Set-Cookie` values for the visit `url` (from `referrer`), set by the site's own server so Safari keeps them 90
 * days: `first_touch` only when the request has none (the first touch wins), `last_touch` always. No touch (a direct
 * or own-site visit) or a `url` on another host: nothing. Callers check that tracking is allowed (the page's opt-out,
 * Do Not Track, Global Privacy Control).
 */
export function touchCookies(input: {
  url: string;
  referrer: string;
  /** the request's `Host` (cookies are set for this host, or the product domain on its own hosts) */
  host: string;
  cookieHeader: string | null | undefined;
  ownDomain: string;
  secure: boolean;
  now?: number | undefined;
  /** cookie names (default `first_touch` / `last_touch`) */
  names?: TouchCookieNames | undefined;
  /** return hosts (default `RETURN_HOSTS`) and the product's other hosts: see `TouchOptions` */
  returnHosts?: readonly string[] | undefined;
  ownHosts?: readonly string[] | undefined;
}): string[] {
  let urlHost: string;
  try {
    urlHost = new URL(input.url).host.toLowerCase();
  } catch {
    return [];
  }
  if (urlHost !== input.host.toLowerCase()) return [];
  const touch = touchFrom(input.url, input.referrer, input.ownDomain, input.now, {
    returnHosts: input.returnHosts,
    ownHosts: input.ownHosts,
  });
  if (!touch) return [];
  const value = serializeTouch(touch);
  const age = FIRST_TOUCH_DAYS * 86_400;
  const names = input.names ?? DEFAULT_NAMES;
  const out: string[] = [];
  if (!parseTouch(cookieValue(input.cookieHeader, names.first)))
    out.push(touchCookie(names.first, value, input.host, input.ownDomain, input.secure, age));
  out.push(touchCookie(names.last, value, input.host, input.ownDomain, input.secure, age));
  return out;
}

/** `Set-Cookie` values deleting both touch cookies (opt-out): page script cannot delete HttpOnly cookies. */
export function clearTouchCookies(
  host: string,
  ownDomain: string,
  secure: boolean,
  names: TouchCookieNames = DEFAULT_NAMES,
): string[] {
  return [names.first, names.last].map((n) => touchCookie(n, "", host, ownDomain, secure, 0));
}

/** Do Not Track or Global Privacy Control in the request headers. */
export const declinedByHeaders = (headers: Headers): boolean =>
  headers.get("dnt") === "1" || headers.get("sec-gpc") === "1";

/**
 * The tracked link of a post (social, video, directory, mail): `https://<site>/go/<channel>/<campaign>/<post id>`,
 * with `?to=<path>` for a page other than the home page. Posting tools put the post's own id in `postId`, so the sale
 * that follows is traced to that post (`first_touch_content`). Codes are made short and safe (`touchCode`). A lone
 * channel that `/go` would read as a short code (`goCode`) gets a trailing slash (`/go/<channel>/`).
 */
export function goLink(
  site: string,
  link: { channel: string; campaign?: string; postId?: string; to?: string; medium?: string },
): string {
  const base = new URL(/^https?:\/\//.test(site) ? site : `https://${site}`);
  const channel = touchCode(link.channel);
  if (!channel) throw new Error("goLink: channel is required");
  const parts = [
    channel,
    touchCode(link.campaign ?? "") || (link.postId ? "post" : ""),
    contentCode(link.postId ?? ""),
  ];
  const segments = parts.filter(Boolean);
  // a lone channel that looks like a short code keeps a trailing slash, so `/go` reads it as a channel
  const path = `/go/${segments.join("/")}${segments.length === 1 && goCode(channel) ? "/" : ""}`;
  const url = new URL(path, base.origin);
  if (link.to && /^\/(?![/\\])/.test(link.to) && link.to !== "/") url.searchParams.set("to", link.to);
  if (link.medium && touchCode(link.medium)) url.searchParams.set("utm_medium", touchCode(link.medium));
  return url.toString();
}

/** Options of the server handlers `goResponse`, `touchResponse` and `attributionResponse`. */
export type AttributionHandlerOptions = {
  /** The product's registrable domain (`example.com`): cookies go on it so app and API hosts read them. */
  ownDomain: string;
  /** Cookie names when the site already has its own touch cookies (value format stays `serializeTouch`). */
  names?: TouchCookieNames;
  /**
   * Whether this request may get touch cookies: give the site's own rule (consent cookie, opt-out). Default: not when
   * Do Not Track / Global Privacy Control is on (`declinedByHeaders`). `/go` still redirects with the UTM tags when
   * this says no; only the cookies are left out.
   */
  allowed?: (request: Request) => boolean;
  /**
   * The landing page of `/go/<channel>/<campaign>/<content>` when the link has no `?to=` (a product's slug mapping):
   * a path on this site. Default `/`.
   */
  landing?: (go: {
    channel: string;
    campaign?: string | undefined;
    content?: string | undefined;
    /** set when the link was a short code `/go/<code>` (`codes`) */
    code?: string | undefined;
  }) => string | undefined;
  /**
   * Short codes `/go/<code>` (one per post, said or shown in a video): a single segment that is not a known channel
   * (`GO_CHANNELS`, plus `codes.channels`) and matches `codes.pattern` (default `GO_CODE_PATTERN`) becomes
   * `utm_source=<source>&utm_medium=<medium>&utm_campaign=<campaign>&utm_content=<code>&ref=<code>`. Anything else
   * keeps the channel behaviour. `false` turns codes off (every single segment is a channel again).
   */
  codes?: false | GoCodeOptions;
  /**
   * Called once per `/go/` click that may be tracked (allowed, not a crawler) with the `link_clicked` properties:
   * the site sends the event (`track("link_clicked", click)`). Errors and rejections are ignored; the redirect never
   * waits for it.
   */
  onClick?: (click: LinkClick, request: Request) => void | Promise<void>;
  /** `/go` path prefix (default `/go`). */
  goPrefix?: string;
  /** `/touch` path (default `/touch`). */
  touchPath?: string;
  now?: () => number;
} & TouchOptions;

const NO_STORE = { "cache-control": "no-store", "x-robots-tag": "noindex" } as const;
/** Crawlers and link-preview fetchers: redirected like everyone, never given cookies. */
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|quora link|whatsapp|bitlybot|headless/i;
const requestHost = (request: Request, url: URL) => request.headers.get("host") ?? url.host;
const mayTrack = (request: Request, opts: AttributionHandlerOptions) =>
  opts.allowed ? opts.allowed(request) : !declinedByHeaders(request.headers);

/**
 * `GET /go/<channel>[/<campaign>[/<content>]][?to=/path]` (framework-neutral: `Request` -> `Response`): 302 to the
 * landing page with the UTM tags and `kgo=1` (`goTarget`), and, when tracking is allowed and the client is not a
 * crawler, the same response sets the HttpOnly `first_touch` (only when absent) and `last_touch` cookies, so Safari
 * keeps them 90 days, and calls `onClick` with the `link_clicked` properties. `GET /go/<code>` (one segment that is
 * a short code, `goCode`) lands the same way with the code's tags (`codes`). Returns `null` when the path is not a
 * `/go/` link.
 */
export function goResponse(request: Request, opts: AttributionHandlerOptions): Response | null {
  const url = new URL(request.url);
  const prefix = `${opts.goPrefix ?? "/go"}/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const rest = url.pathname.slice(prefix.length);
  const [channel = "", campaign, content] = rest.split("/").map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  const search = new URLSearchParams(url.search);
  const codes = opts.codes === false ? undefined : (opts.codes ?? {});
  const code = codes && !rest.includes("/") ? goCode(channel, codes) : undefined;
  const go = code
    ? {
        channel: touchCode(codes?.source ?? "") || "video",
        campaign: touchCode(codes?.campaign ?? "") || "code",
        content: code,
      }
    : { channel: touchCode(channel), campaign: campaign || undefined, content: content || undefined };
  if (code) {
    search.set("utm_medium", touchCode(codes?.medium ?? "") || "social");
    search.set("ref", code);
  }
  if (!search.has("to")) {
    const to = opts.landing?.({ ...go, ...(code ? { code } : {}) });
    if (to) search.set("to", to);
  }
  const location = goTarget(code ? go.channel : channel, go.campaign, go.content, `?${search}`);
  const headers = new Headers({ ...NO_STORE, location });
  if (mayTrack(request, opts) && !BOT_UA.test(request.headers.get("user-agent") ?? "")) {
    if (opts.onClick) {
      const tags = new URL(location, "https://site.invalid").searchParams;
      const click: LinkClick = { utm_source: tags.get("utm_source") ?? GO_UNKNOWN_CHANNEL, path: url.pathname };
      if (code) click.code = code;
      for (const k of ["utm_medium", "utm_campaign", "utm_content"] as const) {
        const v = tags.get(k);
        if (v) click[k] = v;
      }
      try {
        void Promise.resolve(opts.onClick(click, request)).catch(() => undefined);
      } catch {
        // tracking never breaks the redirect
      }
    }
    const host = requestHost(request, url);
    const cookies = touchCookies({
      url: new URL(location, `${url.protocol}//${host}`).href,
      referrer: request.headers.get("referer") ?? "",
      host,
      cookieHeader: request.headers.get("cookie"),
      ownDomain: opts.ownDomain,
      secure: url.protocol === "https:",
      now: opts.now?.(),
      names: opts.names,
      returnHosts: opts.returnHosts,
      ownHosts: opts.ownHosts,
    });
    for (const c of cookies) headers.append("set-cookie", c);
  }
  return new Response(null, { status: 302, headers });
}

/**
 * `POST /touch` `{url, referrer}` sets both touches as HttpOnly cookies (same-origin pages only; nothing when
 * tracking is not allowed); `DELETE /touch` deletes them (opt-out). 204, no body, never cached. Returns `null` when
 * the path is not the touch path.
 */
export async function touchResponse(request: Request, opts: AttributionHandlerOptions): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== (opts.touchPath ?? "/touch")) return null;
  const secure = url.protocol === "https:";
  const host = requestHost(request, url);
  const headers = new Headers(NO_STORE);
  if (request.method === "DELETE") {
    for (const c of clearTouchCookies(host, opts.ownDomain, secure, opts.names)) headers.append("set-cookie", c);
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { ...NO_STORE, allow: "POST, DELETE" } });
  const origin = request.headers.get("origin");
  if (origin && origin !== `${url.protocol}//${host}`) return new Response(null, { status: 403, headers });
  if (!mayTrack(request, opts)) return new Response(null, { status: 204, headers });
  const body = (await request
    .text()
    .then((t) => (t.length > 4096 ? null : JSON.parse(t)))
    .catch(() => null)) as { url?: unknown; referrer?: unknown } | null;
  const cookies = touchCookies({
    url: typeof body?.url === "string" ? body.url : "",
    referrer: typeof body?.referrer === "string" ? body.referrer : "",
    host,
    cookieHeader: request.headers.get("cookie"),
    ownDomain: opts.ownDomain,
    secure,
    now: opts.now?.(),
    names: opts.names,
    returnHosts: opts.returnHosts,
    ownHosts: opts.ownHosts,
  });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 204, headers });
}

/**
 * A page visit carrying touches in `?kt=` (a checkout's `success_url`, a sign-in callback, an app deep link): 302 to
 * the same page without `kt`, restoring the touch cookies that are missing (`restoreTouchCookies`; never a first
 * touch over an existing one; none when tracking is not allowed or for crawlers). `null` for any other request, so
 * call it before the site's own routing.
 */
export function carryResponse(request: Request, opts: AttributionHandlerOptions): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  if (!url.searchParams.has(TOUCH_PARAM)) return null;
  const touches = touchesFromUrl(url);
  url.searchParams.delete(TOUCH_PARAM);
  // Keep the redirect origin-relative even when the path begins with repeated separators.
  const path = url.pathname.replace(/^\/{2,}/, "/");
  const headers = new Headers({ ...NO_STORE, location: `${path}${url.search}${url.hash}` });
  if (mayTrack(request, opts) && !BOT_UA.test(request.headers.get("user-agent") ?? "")) {
    const cookies = restoreTouchCookies(request.headers.get("cookie"), touches, {
      host: requestHost(request, url),
      ownDomain: opts.ownDomain,
      secure: url.protocol === "https:",
      allowed: true,
      names: opts.names,
    });
    for (const c of cookies) headers.append("set-cookie", c);
  }
  return new Response(null, { status: 302, headers });
}

/**
 * The attribution routes in one call for a custom site's server (Worker `fetch`, Hono, Bun.serve, Node via
 * `./node.ts`): `const r = await attributionResponse(request, { ownDomain: "example.com" }); if (r) return r;` before
 * the site's own routing: `/go`, `/touch` and any page visit carrying `?kt=` (`carryResponse`). `null` otherwise.
 */
export async function attributionResponse(request: Request, opts: AttributionHandlerOptions): Promise<Response | null> {
  return goResponse(request, opts) ?? carryResponse(request, opts) ?? (await touchResponse(request, opts));
}
