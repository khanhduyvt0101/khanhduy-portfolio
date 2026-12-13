import { type Dict } from "./util.js";
export declare const FEEDBACK_EVENT = "$feedback";
export declare const FEEDBACK_KINDS: readonly ["scan_correction", "cancel_reason", "paywall_reason", "thumbs", "free_text"];
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
/** apps cap free text at this many characters (code points) */
export declare const FEEDBACK_TEXT_MAX = 500;
export type Feedback = {
    kind: FeedbackKind;
    /** thumbs: 1 = up, -1 = down; otherwise e.g. 1-5 */
    rating?: number;
    /** short snake_case code: too_expensive, just_browsing, wait_for_reset, missing_feature, not_using, found_alternative, other */
    reason?: string;
    /** optional free text, trimmed and capped at 500 characters */
    text?: string;
    scan_id?: string;
    predicted_id?: string;
    chosen_id?: string;
    confidence?: number;
    model?: string;
    surface?: string;
    placement?: string;
    trigger?: string;
    interval?: string;
    issue_id?: string | number;
    $exception_fingerprint?: string;
    [k: string]: unknown;
};
export declare const isFeedbackKind: (k: unknown) => k is FeedbackKind;
/** `$feedback` properties for `f`, or null when `kind` is not one of FEEDBACK_KINDS. Drops undefined/null values,
 * a non-finite rating and empty reason/text; trims reason/text and caps text at FEEDBACK_TEXT_MAX code points. */
export declare function feedbackProps(f: Feedback): Dict | null;
