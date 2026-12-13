import { apiPaths } from "@khanhduy-portfolio/util/api";
import { ReportWidget } from "@kit/feedback/report/widget";
import type { ComponentProps } from "react";
import { Button } from "~/components/ui/button.tsx";
import { Textarea } from "~/components/ui/textarea.tsx";
import { usePublicConfig } from "~/lib/use-public-config.ts";

/** Submit is primary; kind toggles and image buttons are outlined. */
function FeedbackButton(props: ComponentProps<typeof Button>) {
  return <Button variant={props.type === "submit" ? "default" : "outline"} size="sm" {...props} />;
}

/** Styles the widget's `data-slot` hooks with this site's tokens (the widget itself is unstyled). */
const REPORT_STYLES = [
  "flex w-full max-w-md flex-col gap-3 text-sm",
  "[&_form]:flex [&_form]:flex-col [&_form]:gap-3",
  "[&_[data-slot=report-title]]:text-base [&_[data-slot=report-title]]:font-medium",
  "[&_[data-slot=report-kinds]]:flex [&_[data-slot=report-kinds]]:flex-wrap [&_[data-slot=report-kinds]]:gap-2",
  "[&_[data-slot=report-images]]:flex [&_[data-slot=report-images]]:flex-wrap [&_[data-slot=report-images]]:items-center [&_[data-slot=report-images]]:gap-2",
  "[&_[data-slot=report-image]]:flex [&_[data-slot=report-image]]:items-center [&_[data-slot=report-image]]:gap-2",
  "[&_[data-slot=report-add-image]]:cursor-pointer [&_[data-slot=report-add-image]]:rounded-sm [&_[data-slot=report-add-image]]:underline [&_[data-slot=report-add-image]]:underline-offset-4",
  "[&_[data-slot=report-add-image]:has(:focus-visible)]:ring-3 [&_[data-slot=report-add-image]:has(:focus-visible)]:ring-ring/50",
  "[&_[data-slot=report-notify]]:flex [&_[data-slot=report-notify]]:items-center [&_[data-slot=report-notify]]:gap-2",
  "[&_textarea[aria-invalid=true]]:border-destructive [&_[data-slot=report-error]]:text-destructive",
  "data-[slot=report-sent]:items-start",
  "[&_[data-slot=report-mine]]:flex [&_[data-slot=report-mine]]:flex-col [&_[data-slot=report-mine]]:gap-2",
  "[&_[data-slot=report-mine-title]]:font-medium [&_[data-slot=report-mine]_ul]:flex [&_[data-slot=report-mine]_ul]:flex-col [&_[data-slot=report-mine]_ul]:gap-2",
  "[&_[data-slot=report-mine-item]]:flex [&_[data-slot=report-mine-item]]:items-baseline [&_[data-slot=report-mine-item]]:gap-2 [&_[data-slot=report-mine-item]]:text-muted-foreground",
  "[&_[data-slot=report-mine-status]]:shrink-0 [&_[data-slot=report-mine-status]]:rounded-md [&_[data-slot=report-mine-status]]:border [&_[data-slot=report-mine-status]]:px-1.5 [&_[data-slot=report-mine-status]]:text-xs [&_[data-slot=report-mine-status]]:font-medium [&_[data-slot=report-mine-status]]:text-foreground",
].join(" ");

/**
 * The kit report form (bug, idea, question, praise, up to 3 screenshots) with this site's primitives, plus the
 * user's own reports and their status. Signed-in pages only: the API sends it to the feedback service.
 */
export function Feedback() {
  const { apiUrl, release } = usePublicConfig();
  return (
    <ReportWidget
      endpoint={`${apiUrl}${apiPaths.feedback}`}
      release={release}
      className={REPORT_STYLES}
      components={{ Button: FeedbackButton, Textarea }}
    />
  );
}
