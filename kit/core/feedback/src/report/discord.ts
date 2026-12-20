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
/** Second field of the bug modal: what the user expected (complete at submit time, `completeness.ts`). */
export const FEEDBACK_EXPECTED_FIELD = "expected";
/** A bug's "what happened" must say at least this much (Discord enforces it in the modal). */
export const MIN_BUG_MESSAGE = 15;

export const KIND_CHOICES = REPORT_KINDS.map((kind) => ({
  name: { bug: "Bug", idea: "Idea", question: "Question", praise: "Praise" }[kind],
  value: kind,
}));

/** The modal to show for a kind (action row = 1, text input = 4, paragraph style = 2). */
export function feedbackModal(
  kind: ReportKind = "bug",
  labels: { title?: string; message?: string; bugMessage?: string; expected?: string } = {},
) {
  const field = (custom_id: string, label: string, min: number, max: number) => ({
    type: 1 as const,
    components: [
      { type: 4 as const, custom_id, style: 2 as const, label, min_length: min, max_length: max, required: true },
    ],
  });
  // A bug asks "what happened" (long enough to act on) and "what did you expect" in the modal itself: Discord has no
  // inline follow-up, so the report is complete when it is sent.
  return {
    custom_id: `${FEEDBACK_MODAL_ID}:${kind}`,
    title: labels.title ?? "Send feedback",
    components:
      kind === "bug"
        ? [
            field(
              FEEDBACK_MESSAGE_FIELD,
              labels.bugMessage ?? "What did you do, and what happened?",
              MIN_BUG_MESSAGE,
              MAX_MESSAGE_CHARS - 1000,
            ),
            field(FEEDBACK_EXPECTED_FIELD, labels.expected ?? "What did you expect to happen?", 3, 1000),
          ]
        : [
            field(
              FEEDBACK_MESSAGE_FIELD,
              labels.message ?? "What happened, or what would you like?",
              1,
              MAX_MESSAGE_CHARS,
            ),
          ],
  };
}

/**
 * The report text of a submitted modal: the message, and for a bug the expectation under the fixed label triage
 * reads. `field` is the bot library's getter (`interaction.fields.getTextInputValue`); a missing field reads empty.
 */
export function modalMessage(kind: ReportKind, field: (id: string) => string | null | undefined): string {
  const read = (id: string) => {
    try {
      return (field(id) ?? "").trim();
    } catch {
      return "";
    }
  };
  const message = read(FEEDBACK_MESSAGE_FIELD);
  const expected = kind === "bug" ? read(FEEDBACK_EXPECTED_FIELD) : "";
  return expected ? `${message}\nExpected: ${expected}` : message;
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
  /** Channel the command was used in. */
  channelId?: string | null;
  /** Bot release (stored as `bot_version`). */
  botVersion?: string;
  /**
   * What the bot knows about this user's situation at submit time, e.g. `voice_region`, `in_voice`,
   * `last_audio_errors` (codes, newest last), `last_command`. Codes and short values only: never message text.
   */
  diagnostics?: Record<string, unknown>;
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
    diagnostics: {
      ...(report.diagnostics ?? {}),
      ...(report.guildId ? { guild_id: report.guildId } : {}),
      ...(report.channelId ? { channel_id: report.channelId } : {}),
      ...(report.botVersion ? { bot_version: report.botVersion } : {}),
      ...(report.locale ? { locale: report.locale } : {}),
      form_kind: report.kind,
    },
    ...(report.locale ? { locale: report.locale } : {}),
  });
}

/** One line to answer the user with (ephemeral). */
export function replyFor(result: ReportResult): string {
  if (result.ok) return "Thanks, your feedback was received.";
  if (result.error === "rate_limited") return "You sent a lot of feedback just now. Please try again later.";
  return "Your feedback could not be sent. Please try again later.";
}
