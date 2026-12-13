import { env } from "cloudflare:workers";
import { perUserLimit, reportRoute } from "@kit/feedback/report/route";
import { createFeedbackClient } from "@kit/feedback/report/server";
import { sessionUser } from "./session-user.ts";
import { captureException } from "./telemetry.ts";

/**
 * Reports (bug, idea, question, praise with screenshots) of signed-in users, forwarded to the feedback service with
 * this app's server key (kit/core/feedback, `report`). Only production sends; every other environment captures the
 * report in the Worker log. FEEDBACK_URL and FEEDBACK_APP_ID are public production vars, FEEDBACK_SERVER_KEY a
 * production secret. Thumbs and short reasons are not reports: they are watch events (`signal`).
 */
export const feedbackReports = reportRoute({
  service: () =>
    createFeedbackClient({
      url: env.FEEDBACK_URL,
      appId: env.FEEDBACK_APP_ID,
      serverKey: env.FEEDBACK_SERVER_KEY,
      environment: env.APP_ENV,
      platform: "web",
      appVersion: env.APP_RELEASE,
    }),
  user: async (request) => {
    const user = await sessionUser(request.headers);
    if (!user) return null;
    // Team members (an address on the product's own domain) are flagged internal, not routed elsewhere.
    const internal = user.email.endsWith(`@${new URL(env.WEBSITE_URL).hostname}`);
    return { id: user.id, email: user.email, internal };
  },
  // Per isolate, enough to stop a stuck button or a script; the service enforces the real daily quotas.
  allow: perUserLimit({ max: 5, windowMs: 60_000 }),
  onError: (error, context) => captureException(error, { tags: { where: "feedback_report", code: context.code } }),
});
