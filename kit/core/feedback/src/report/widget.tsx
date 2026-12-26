/**
 * Report form for React: kind, message, up to 3 screenshots (choose or paste), automatic page context, a sent state
 * and a small "My reports" list. Unstyled (plain elements with `data-slot` hooks); pass shadcn primitives through
 * `components` to match the product:
 *
 *   <ReportWidget endpoint={`${apiUrl}/api/feedback`} release={release} components={{ Button, Textarea }} />
 *
 * It talks only to the product API (`./route.ts`), never to the feedback service.
 */
import {
  type ClipboardEvent,
  type ComponentType,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useState,
} from "react";
import {
  canCaptureScreen,
  captureScreenshot,
  fetchMyReports,
  prepareImage,
  type ReportClientOptions,
  sendReport,
  startCapture,
} from "./client.ts";
import { type CaptureQuestion, checkDraft, withAnswers } from "./completeness.ts";
import {
  MAX_IMAGES,
  MAX_MESSAGE_CHARS,
  REPORT_KINDS,
  type Report,
  type ReportKind,
  type ReportStatus,
} from "./contract.ts";

export interface ReportLabels {
  title: string;
  kinds: Record<ReportKind, string>;
  placeholder: string;
  addImage: string;
  image: string;
  removeImage: string;
  notify: string;
  submit: string;
  sending: string;
  sent: string;
  another: string;
  error: string;
  rateLimited: string;
  /** Shown when Send is pressed with no message and no screenshot. */
  empty: string;
  /** A bug with a screenshot but no words. */
  needWhat: string;
  /** Above the inline questions a vague bug gets (asked once; Send again sends). */
  askIntro: string;
  questions: Record<CaptureQuestion, string>;
  /** One-tap screenshot (browsers with screen capture). */
  takeScreenshot: string;
  mine: string;
  statuses: Record<ReportStatus, string>;
}

export const DEFAULT_REPORT_LABELS: ReportLabels = {
  title: "Send feedback",
  kinds: { bug: "Bug", idea: "Idea", question: "Question", praise: "Praise" },
  placeholder: "What happened, or what would you like? You can paste a screenshot.",
  addImage: "Add screenshot",
  image: "Screenshot",
  removeImage: "Remove",
  notify: "Tell me when it is fixed",
  submit: "Send",
  sending: "Sending...",
  sent: "Thanks, we received it.",
  another: "Send another",
  error: "Could not send. Please try again.",
  rateLimited: "You sent a lot just now. Please try again later.",
  empty: "Write a message or add a screenshot.",
  needWhat: "Tell us in a few words what happened.",
  askIntro: "Two quick questions help us fix it without asking you later:",
  questions: {
    what_happened: "What did you do, and what happened?",
    expected: "What did you expect to happen?",
  },
  takeScreenshot: "Take screenshot",
  mine: "My reports",
  statuses: {
    received: "Received",
    in_progress: "In progress",
    fix_on_the_way: "Fix on the way",
    fixed: "Fixed",
    closed: "Closed",
  },
};

type ButtonProps = {
  type?: "button" | "submit";
  disabled?: boolean;
  "aria-pressed"?: boolean;
  onClick?: () => void;
  className?: string;
  children?: ReactNode;
};
type TextareaProps = {
  name?: string;
  value?: string;
  maxLength?: number;
  placeholder?: string;
  rows?: number;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  onChange?: (event: { target: { value: string } }) => void;
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  className?: string;
};

export interface ReportWidgetProps extends ReportClientOptions {
  /** Release of the page (public config); sent with the automatic context. */
  release?: string;
  /** Show the "My reports" list under the form. Default true. */
  showMine?: boolean;
  /** Show the heading. Default true; the form keeps its accessible name either way. */
  showTitle?: boolean;
  /** Offer notifications. Default true; false always submits without opting in. */
  showNotify?: boolean;
  /** Allow screenshots. Default true. Enforce guest attachment restrictions at the product API too. */
  allowImages?: boolean;
  labels?: Partial<ReportLabels>;
  className?: string;
  components?: { Button?: ComponentType<ButtonProps>; Textarea?: ComponentType<TextareaProps> };
  onSubmitted?: (id: string) => void;
}

type Status = "idle" | "sending" | "sent" | "error" | "rate_limited" | "empty" | "ask";
/** Hidden but still focusable, so the screenshot picker is reachable with the keyboard (`display: none` is not). */
const VISUALLY_HIDDEN = {
  position: "absolute",
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;
const DefaultButton = (p: ButtonProps) => <button {...p} />;
const DefaultTextarea = (p: TextareaProps) => <textarea {...p} />;

export function ReportWidget(props: ReportWidgetProps) {
  const allowImages = props.allowImages !== false;
  const showNotify = props.showNotify !== false;
  // When the sender's permissions change, discard the draft (including any pending captures).
  return <ReportForm key={`${allowImages}:${showNotify}`} {...props} />;
}

function ReportForm(props: ReportWidgetProps) {
  const { allowImages = true, showNotify = true, showTitle = true } = props;
  const labels = {
    ...DEFAULT_REPORT_LABELS,
    ...(allowImages ? {} : { placeholder: "What happened, or what would you like?", empty: "Write a message." }),
    ...props.labels,
  };
  const Button = props.components?.Button ?? DefaultButton;
  const Textarea = props.components?.Textarea ?? DefaultTextarea;
  const [kind, setKind] = useState<ReportKind>("bug");
  const [message, setMessage] = useState("");
  const [images, setImages] = useState<Blob[]>([]);
  const [notify, setNotify] = useState(false);
  const [status, setStatus] = useState<Status>("idle");
  // One id per draft: a retry after an error sends the same id, so the service stores it once.
  const [draftId, setDraftId] = useState(() => crypto.randomUUID());
  const [mine, setMine] = useState<Report[] | null>(null);
  // Questions of the completeness rules, asked once per draft; the answers go into the message under fixed labels.
  const [asked, setAsked] = useState<CaptureQuestion[] | null>(null);
  const [answers, setAnswers] = useState<Partial<Record<CaptureQuestion, string>>>({});
  const [canShoot, setCanShoot] = useState(false);
  useEffect(() => {
    startCapture();
    if (allowImages) setCanShoot(canCaptureScreen());
  }, [allowImages]);
  const titleId = useId();
  const errorId = useId();
  const hasContent = message.trim() !== "" || images.length > 0;

  const { endpoint, credentials, fetch: fetchImpl, showMine } = props;
  const loadMine = useCallback(() => {
    if (showMine === false) return;
    const options: ReportClientOptions = {};
    if (endpoint !== undefined) options.endpoint = endpoint;
    if (credentials !== undefined) options.credentials = credentials;
    if (fetchImpl !== undefined) options.fetch = fetchImpl;
    void fetchMyReports(options).then(setMine);
  }, [endpoint, credentials, fetchImpl, showMine]);
  useEffect(loadMine, [loadMine]);

  async function addImages(files: Iterable<File>) {
    const picked = [...files].filter((file) => file.type.startsWith("image/"));
    if (picked.length === 0) return;
    const prepared = await Promise.all(picked.map((file) => prepareImage(file)));
    setImages((current) => [...current, ...prepared].slice(0, MAX_IMAGES));
    if (status === "empty") setStatus("idle");
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...event.clipboardData.files];
    if (files.some((file) => file.type.startsWith("image/"))) {
      event.preventDefault();
      void addImages(files);
    }
  }

  async function shoot() {
    const shot = await captureScreenshot();
    if (shot) setImages((current) => [...current, shot].slice(0, MAX_IMAGES));
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (status === "sending") return;
    const form = event.currentTarget as HTMLFormElement;
    const focus = (name: string) => (form.elements.namedItem(name) as HTMLElement | null)?.focus();
    if (!hasContent) {
      // Inline error with focus on the field, instead of a disabled button that does not say why.
      setStatus("empty");
      focus("message");
      return;
    }
    const full = withAnswers(message, answers);
    const check = checkDraft({ kind, message: full, attachments: images.length });
    if (asked === null && check.ask.length > 0) {
      setAsked(check.ask);
      setStatus("ask");
      return;
    }
    if (check.blocked) {
      setStatus("empty");
      focus(asked?.includes("what_happened") ? "what_happened" : "message");
      return;
    }
    setStatus("sending");
    const draft = {
      kind,
      message: full,
      images: allowImages ? images : [],
      notify: showNotify && notify,
      id: draftId,
      ...(props.release ? { release: props.release } : {}),
    };
    const result = await sendReport(draft, props);
    if (!result.ok) {
      setStatus(result.error === "rate_limited" ? "rate_limited" : "error");
      return;
    }
    setStatus("sent");
    props.onSubmitted?.(result.id);
    loadMine();
  }

  function reset() {
    setMessage("");
    setImages([]);
    setNotify(false);
    setAsked(null);
    setAnswers({});
    setDraftId(crypto.randomUUID());
    setStatus("idle");
  }

  const list =
    mine && mine.length > 0 ? (
      <section data-slot="report-mine" aria-label={labels.mine}>
        <p data-slot="report-mine-title">{labels.mine}</p>
        <ul>
          {mine.map((report) => (
            <li key={report.id} data-slot="report-mine-item" data-status={report.status}>
              <span data-slot="report-mine-status">{labels.statuses[report.status] ?? report.status}</span>{" "}
              <span data-slot="report-mine-message">{report.message.slice(0, 120) || "-"}</span>
              {report.fix?.note ? <span data-slot="report-mine-note"> {report.fix.note}</span> : null}
            </li>
          ))}
        </ul>
      </section>
    ) : null;

  if (status === "sent") {
    return (
      <div data-slot="report-sent" className={props.className}>
        <p role="status">{labels.sent}</p>
        <Button type="button" onClick={reset}>
          {labels.another}
        </Button>
        {list}
      </div>
    );
  }

  return (
    <div data-slot="report" className={props.className}>
      <form
        aria-labelledby={showTitle ? titleId : undefined}
        aria-label={showTitle ? undefined : labels.title}
        onSubmit={onSubmit}
      >
        {showTitle ? (
          <p id={titleId} data-slot="report-title">
            {labels.title}
          </p>
        ) : null}
        <div data-slot="report-kinds" role="group">
          {REPORT_KINDS.map((value) => (
            <Button key={value} type="button" aria-pressed={kind === value} onClick={() => setKind(value)}>
              {labels.kinds[value]}
            </Button>
          ))}
        </div>
        <Textarea
          name="message"
          rows={4}
          value={message}
          maxLength={MAX_MESSAGE_CHARS}
          placeholder={labels.placeholder}
          aria-label={labels.placeholder}
          aria-invalid={status === "empty"}
          aria-describedby={status === "empty" || status === "error" || status === "rate_limited" ? errorId : undefined}
          onChange={(event) => {
            setMessage(event.target.value);
            if (status === "empty") setStatus("idle");
          }}
          onPaste={allowImages ? onPaste : undefined}
        />
        {allowImages ? (
          <div data-slot="report-images">
            {images.map((image, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the list only grows or shrinks by explicit user action
              <span key={index} data-slot="report-image">
                {`${labels.image} ${index + 1} (${Math.ceil(image.size / 1024)} kB)`}{" "}
                <Button type="button" onClick={() => setImages(images.filter((_, i) => i !== index))}>
                  {labels.removeImage}
                </Button>
              </span>
            ))}
            {images.length < MAX_IMAGES && canShoot ? (
              <Button type="button" onClick={() => void shoot()}>
                {labels.takeScreenshot}
              </Button>
            ) : null}
            {images.length < MAX_IMAGES ? (
              <label data-slot="report-add-image">
                {labels.addImage}
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  style={VISUALLY_HIDDEN}
                  onChange={(event) => {
                    if (event.target.files) void addImages(event.target.files);
                    event.target.value = "";
                  }}
                />
              </label>
            ) : null}
          </div>
        ) : null}
        {asked && asked.length > 0 ? (
          <div data-slot="report-questions">
            <p data-slot="report-questions-intro">{labels.askIntro}</p>
            {asked.map((question) => (
              <Textarea
                key={question}
                name={question}
                rows={2}
                value={answers[question] ?? ""}
                maxLength={1000}
                placeholder={labels.questions[question]}
                aria-label={labels.questions[question]}
                onChange={(event) => {
                  setAnswers((current) => ({ ...current, [question]: event.target.value }));
                  if (status === "empty") setStatus("idle");
                }}
              />
            ))}
          </div>
        ) : null}
        {showNotify ? (
          <label data-slot="report-notify">
            <input type="checkbox" checked={notify} onChange={(event) => setNotify(event.target.checked)} />{" "}
            {labels.notify}
          </label>
        ) : null}
        <Button type="submit" disabled={status === "sending"}>
          {status === "sending" ? labels.sending : labels.submit}
        </Button>
        {status === "error" || status === "rate_limited" || status === "empty" ? (
          <p id={errorId} data-slot="report-error" role="alert">
            {status === "rate_limited"
              ? labels.rateLimited
              : status === "empty"
                ? hasContent
                  ? labels.needWhat
                  : labels.empty
                : labels.error}
          </p>
        ) : null}
      </form>
      {list}
    </div>
  );
}
