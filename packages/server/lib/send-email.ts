import { env } from "cloudflare:workers";
import { render } from "@react-email/render";
import type { ReactElement } from "react";
import { cashbook } from "./cashbook.ts";
import { captureHandled, track } from "./telemetry.ts";

export interface Mail {
  to: string;
  subject: string;
  /** Short stable name for analytics and cashbook (`magic_link`, `receipt`). */
  kind: string;
  body: ReactElement;
}

/** Price of one email in USD past the included monthly quota (Cloudflare Email Service), reported to cashbook. */
const EMAIL_USD = 0.00035;

/** Emails captured instead of sent (every environment but production, or no `EMAIL` binding). Newest last. */
export const outbox: { to: string; subject: string; kind: string; text: string }[] = [];

/** `Name <address>` or a bare address, as the sender the email binding takes. */
export function sender(from: string): string | { email: string; name: string } {
  const match = /^\s*(.*?)\s*<([^<>\s]+)>\s*$/.exec(from);
  if (!match?.[2]) return from.trim();
  return match[1] ? { email: match[2], name: match[1] } : match[2];
}

/**
 * Sends a transactional email with the Worker's email binding (`EMAIL`, Cloudflare Email Service) in production;
 * captures it in `outbox` elsewhere, so previews, local development and tests never email real people. No API key:
 * the sending domain is onboarded once at the host. The cost is recorded through cashbook. Never throws: returns
 * false when the email was refused or failed.
 */
export async function sendEmail(mail: Mail): Promise<boolean> {
  try {
    const [html, text] = await Promise.all([render(mail.body), render(mail.body, { plainText: true })]);
    if (env.APP_ENV !== "production" || !env.EMAIL) {
      outbox.push({ to: mail.to, subject: mail.subject, kind: mail.kind, text });
      if (outbox.length > 50) outbox.shift();
      console.log(`[email:captured] ${mail.kind}: ${mail.subject}`);
      // Local development only: print the text so the sign-in link can be opened (never in a deployed preview's logs).
      if (env.APP_ENV === "development") console.log(`[email:captured] to ${mail.to}\n${text}`);
      return true;
    }
    await cashbook().guard({ vendor: "cloudflare", feature: "email", usd: EMAIL_USD }, () =>
      env.EMAIL.send({ from: sender(env.EMAIL_FROM), to: mail.to, subject: mail.subject, html, text }),
    );
    track("email_sent", { email_kind: mail.kind });
    return true;
  } catch (error) {
    track("email_failed", { email_kind: mail.kind });
    captureHandled(error, { where: "email_send", email_kind: mail.kind });
    return false;
  }
}
