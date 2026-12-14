import { env } from "cloudflare:workers";
import {
  CONTACT_LIMITS,
  checkContact,
  contactFailure,
  contactUserId,
  FEEDBACK_APP_ID,
  FEEDBACK_URL,
  feedbackMeta,
  isAllowedOrigin,
} from "~/lib/contact.ts";

/**
 * `POST /api/contact` `{name, email, topic, message, website, elapsed_ms}`: the footer contact form. Validates with
 * the form's limits (lib/contact.ts), answers bots (honeypot `website` filled, or sent under 2 s after opening) 200
 * like a success without forwarding, and forwards a real message server-side to the kit feedback service as app
 * `khanhduy-portfolio` (service binding `FEEDBACK`) with the Worker secret `FEEDBACK_SERVER_KEY` (the key never reaches the browser). Same-origin
 * only. Per-sender and per-app caps live in the feedback service (429 -> "Too many messages").
 */

const NO_STORE = { "cache-control": "no-store", "x-robots-tag": "noindex" };

function reply(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

export function loader() {
  return new Response(null, { status: 405, headers: { allow: "POST", ...NO_STORE } });
}

export async function action({ request }: { request: Request }) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST", ...NO_STORE } });
  if (!isAllowedOrigin(request.headers.get("origin"), request.url, env.WEBSITE_URL))
    return reply(403, { ok: false, error: "forbidden", message: "Invalid request." });
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json"))
    return reply(415, { ok: false, error: "invalid", message: "Invalid request." });
  if (Number(request.headers.get("content-length") ?? 0) > CONTACT_LIMITS.bodyBytes)
    return reply(413, { ok: false, error: "invalid", message: "Your message is too long." });

  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > CONTACT_LIMITS.bodyBytes)
    return reply(413, { ok: false, error: "invalid", message: "Your message is too long." });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400, { ok: false, error: "invalid", message: "Invalid request." });
  }

  const check = checkContact(body);
  if (check.kind === "bot") return reply(200, { ok: true });
  if (check.kind === "invalid")
    return reply(400, { ok: false, error: "invalid", field: check.field, message: check.message });

  const key = env.FEEDBACK_SERVER_KEY;
  if (!key) {
    console.error("contact: FEEDBACK_SERVER_KEY is not set");
    return reply(502, contactFailure(500) ?? {});
  }
  const id = crypto.randomUUID();
  const form = new FormData();
  form.append("meta", JSON.stringify(feedbackMeta(check.data, env, id)));
  let status: number;
  try {
    // Through the service binding (a same-account workers.dev fetch answers 1042); plain fetch where it is absent.
    const send = env.FEEDBACK ? env.FEEDBACK.fetch.bind(env.FEEDBACK) : fetch;
    const response = await send(FEEDBACK_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "x-app-id": FEEDBACK_APP_ID,
        "x-platform": "web",
        "x-user-id": await contactUserId(check.data.email),
      },
      body: form,
    });
    status = response.status;
    if (!response.ok)
      console.error(`contact: feedback service answered ${status}: ${(await response.text()).slice(0, 300)}`);
  } catch (error) {
    console.error("contact: feedback service unreachable", error);
    status = 503;
  }
  const failure = contactFailure(status);
  if (failure) return reply(failure.status, { ok: false, error: failure.error, message: failure.message });
  console.log(`contact: report ${id} sent`);
  return reply(200, { ok: true });
}
