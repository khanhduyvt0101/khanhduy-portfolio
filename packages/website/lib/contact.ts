/**
 * The footer contact form (components/mini/contact-dialog.tsx) and its route `POST /api/contact`
 * (app/routes/api-contact.ts): shared limits, the server-side validation and the request to the kit feedback service.
 * Pure functions, so the rules are unit-tested (test/contact.test.ts) and the browser uses the same limits.
 */

export const CONTACT_TOPICS = ["Project idea", "Collaboration", "One of my apps", "Something else"] as const;
export type ContactTopic = (typeof CONTACT_TOPICS)[number];

export const CONTACT_LIMITS = {
  name: 100,
  email: 254,
  messageMin: 10,
  messageMax: 4000,
  /** A human needs at least this long between opening the dialog and sending. */
  minElapsedMs: 2000,
  /** Largest accepted JSON body. */
  bodyBytes: 16_384,
} as const;

/** What the browser posts. `website` is the hidden honeypot; `elapsed_ms` = time since the dialog opened. */
export interface ContactInput {
  name: string;
  email: string;
  topic: ContactTopic;
  message: string;
}

export type ContactCheck =
  | { kind: "ok"; data: ContactInput }
  /** A bot (honeypot filled or sent too fast): answered 200 like a success, nothing is forwarded. */
  | { kind: "bot" }
  | { kind: "invalid"; field: keyof ContactInput | "body"; message: string };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Validates a parsed JSON body with the same limits the form enforces. */
export function checkContact(body: unknown): ContactCheck {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return { kind: "invalid", field: "body", message: "Invalid request." };
  const b = body as Record<string, unknown>;
  // Bots first, before any error message could teach them the rules.
  if (typeof b.website === "string" && b.website.trim() !== "") return { kind: "bot" };
  const elapsed = b.elapsed_ms;
  if (typeof elapsed !== "number" || !Number.isFinite(elapsed) || elapsed < CONTACT_LIMITS.minElapsedMs)
    return { kind: "bot" };

  const name = text(b.name);
  if (!name || name.length > CONTACT_LIMITS.name)
    return {
      kind: "invalid",
      field: "name",
      message: `Please enter your name (up to ${CONTACT_LIMITS.name} characters).`,
    };
  const email = text(b.email);
  if (email.length > CONTACT_LIMITS.email || !EMAIL.test(email))
    return { kind: "invalid", field: "email", message: "Please enter a valid email address." };
  const topic = text(b.topic);
  if (!(CONTACT_TOPICS as readonly string[]).includes(topic))
    return { kind: "invalid", field: "topic", message: "Please pick a topic." };
  const message = text(b.message);
  if (message.length < CONTACT_LIMITS.messageMin || message.length > CONTACT_LIMITS.messageMax)
    return {
      kind: "invalid",
      field: "message",
      message: `Your message needs ${CONTACT_LIMITS.messageMin} to ${CONTACT_LIMITS.messageMax} characters.`,
    };
  return { kind: "ok", data: { name, email, topic: topic as ContactTopic, message } };
}

/**
 * Same-origin check: the browser's `Origin` must be this Worker's own origin (the request URL) or the configured site
 * origin (`WEBSITE_URL`: www in production, the preview URL on a preview). A missing Origin is refused too.
 */
export function isAllowedOrigin(origin: string | null, requestUrl: string, websiteUrl?: string): boolean {
  if (!origin) return false;
  const allowed = new Set<string>([new URL(requestUrl).origin]);
  if (websiteUrl) {
    try {
      allowed.add(new URL(websiteUrl).origin);
    } catch {
      // a malformed WEBSITE_URL adds nothing
    }
  }
  return allowed.has(origin);
}

/** `web:` + the first 24 hex characters of sha256(lowercased email): an opaque, stable sender id. */
export async function contactUserId(email: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.trim().toLowerCase()));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `web:${hex.slice(0, 24)}`;
}

export const FEEDBACK_URL = "https://kit-feedback.khanhduyvt0101.workers.dev/v1/feedback";
export const FEEDBACK_APP_ID = "khanhduy-portfolio";

/**
 * The `meta` part of `POST /v1/feedback`. `diagnostics.name`/`diagnostics.topic` are read by the owner's Telegram
 * forward (~/.hermes/scripts/khanhduy-contact-notify.py): keep those names.
 */
export function feedbackMeta(
  data: ContactInput,
  env: { APP_ENV?: string; APP_RELEASE?: string },
  id: string,
): Record<string, unknown> {
  const appEnv = env.APP_ENV || "preview";
  return {
    id,
    app_id: FEEDBACK_APP_ID,
    platform: "web",
    kind: "question",
    message: data.message,
    app_version: env.APP_RELEASE || "web",
    os_version: "web",
    locale: "en",
    source: "other",
    contact_email: data.email,
    internal: appEnv !== "production",
    distribution: appEnv,
    diagnostics: { name: data.name, topic: data.topic },
  };
}

/** The friendly text the form shows for a feedback service answer (`null` = sent). */
export function contactFailure(status: number): { status: number; error: string; message: string } | null {
  if (status >= 200 && status < 300) return null;
  if (status === 429) return { status: 429, error: "rate_limited", message: "Too many messages, try again later." };
  return { status: 502, error: "failed", message: "Couldn't send. Please email me instead." };
}
