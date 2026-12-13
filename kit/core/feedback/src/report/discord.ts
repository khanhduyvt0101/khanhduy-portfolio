/**
 * Report helper for a chat bot (Discord): `/feedback kind:<kind>` opens a modal with one text field, the modal's
 * submission becomes a report of the `user` identity with the Discord user id, platform `discord`. No dependency on
 * a bot library: the modal is the platform's plain JSON shape, which bot libraries accept as it is.
 */
import { isReportKind, MAX_MESSAGE_CHARS, REPORT_KINDS, type ReportKind, type ReportResult } from "./contract.ts";
import type { FeedbackClient } from "./server.ts";

export const FEEDBACK_COMMAND = "feedback";
/** `custom_id` prefix of the modal; the chosen kind follows after a colon. */
export const FEEDBACK_MODAL_ID = "kit_feedback";
export const FEEDBACK_MESSAGE_FIELD = "message";

export const KIND_CHOICES = REPORT_KINDS.map((kind) => ({
  name: { bug: "Bug", idea: "Idea", question: "Question", praise: "Praise" }[kind],
  value: kind,
}));

/** The modal to show for a kind (action row = 1, text input = 4, paragraph style = 2). */
export function feedbackModal(kind: ReportKind = "bug", labels: { title?: string; message?: string } = {}) {
  return {
    custom_id: `${FEEDBACK_MODAL_ID}:${kind}`,
    title: labels.title ?? "Send feedback",
    components: [
      {
        type: 1 as const,
        components: [
          {
            type: 4 as const,
            custom_id: FEEDBACK_MESSAGE_FIELD,
            style: 2 as const,
            label: labels.message ?? "What happened, or what would you like?",
            min_length: 1,
            max_length: MAX_MESSAGE_CHARS,
            required: true,
          },
        ],
      },
    ],
  };
}

/** The kind of a submitted modal, or null when the `custom_id` is not this helper's modal. */
export function modalKind(customId: string): ReportKind | null {
  const [prefix, kind] = customId.split(":");
  return prefix === FEEDBACK_MODAL_ID ? (isReportKind(kind) ? kind : "bug") : null;
}

export interface DiscordReport {
  /** Discord user id (a snowflake). */
  userId: string;
  kind: ReportKind;
  message: string;
  /** Server the command was used in; stored in the diagnostics. */
  guildId?: string | null;
  locale?: string;
  /** Team member or test server: flagged internal. */
  internal?: boolean;
}

/** Submits through a client created with `platform: "discord"`; outside production the report is captured. */
export function submitDiscordReport(client: FeedbackClient, report: DiscordReport): Promise<ReportResult> {
  return client.submitReport({
    userId: report.userId,
    kind: report.kind,
    message: report.message,
    distinctId: report.userId,
    internal: report.internal === true,
    diagnostics: report.guildId ? { guild_id: report.guildId } : {},
    ...(report.locale ? { locale: report.locale } : {}),
  });
}

/** One line to answer the user with (ephemeral). */
export function replyFor(result: ReportResult): string {
  if (result.ok) return "Thanks, your feedback was received.";
  if (result.error === "rate_limited") return "You sent a lot of feedback just now. Please try again later.";
  return "Your feedback could not be sent. Please try again later.";
}
