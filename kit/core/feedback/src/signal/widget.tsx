/**
 * Signal widget (thumbs + short text) for React. The report form with screenshots is `../report/widget.tsx`. Unstyled by default (plain elements with `data-slot` hooks and class name props);
 * pass shadcn primitives through `components` to match the product's UI:
 *
 *   <SignalWidget endpoint={`${apiUrl}/api/signal`} surface="pricing" components={{ Button, Textarea }} />
 */
import { type ComponentType, type FormEvent, type ReactNode, useId, useState } from "react";
import { type SubmitOptions, submitSignal } from "./client.ts";
import { SIGNAL_TEXT_MAX, type SignalInput } from "./contract.ts";

export interface SignalLabels {
  title: string;
  up: string;
  down: string;
  placeholder: string;
  submit: string;
  sending: string;
  sent: string;
  error: string;
}

export const DEFAULT_LABELS: SignalLabels = {
  title: "Was this helpful?",
  up: "Yes",
  down: "No",
  placeholder: "Tell us more (optional)",
  submit: "Send feedback",
  sending: "Sending...",
  sent: "Thanks for the feedback.",
  error: "Could not send. Please try again.",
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
  id?: string;
  name?: string;
  value?: string;
  maxLength?: number;
  placeholder?: string;
  rows?: number;
  "aria-label"?: string;
  onChange?: (event: { target: { value: string } }) => void;
  className?: string;
};

export interface SignalWidgetProps extends SubmitOptions {
  /** Where the widget sits (`pricing`, `settings`). Sent as `surface`. */
  surface?: string;
  /** Show the thumbs question. Default true; false = free text only. */
  thumbs?: boolean;
  labels?: Partial<SignalLabels>;
  className?: string;
  /** Replace the primitives (shadcn `Button`, `Textarea`). */
  components?: { Button?: ComponentType<ButtonProps>; Textarea?: ComponentType<TextareaProps> };
  /** Replace the network call (tests, native shells). */
  submit?: (input: SignalInput) => Promise<{ ok: boolean }>;
  onSubmitted?: (input: SignalInput) => void;
}

type Status = "idle" | "sending" | "sent" | "error";

const DefaultButton = (p: ButtonProps) => <button {...p} />;
const DefaultTextarea = (p: TextareaProps) => <textarea {...p} />;

export function SignalWidget(props: SignalWidgetProps) {
  const labels = { ...DEFAULT_LABELS, ...props.labels };
  const Button = props.components?.Button ?? DefaultButton;
  const Textarea = props.components?.Textarea ?? DefaultTextarea;
  const thumbs = props.thumbs !== false;
  const [rating, setRating] = useState<1 | -1 | undefined>(undefined);
  const [text, setText] = useState("");
  const [trap, setTrap] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const titleId = useId();
  const canSend = status !== "sending" && (rating !== undefined || text.trim() !== "");

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!canSend) return;
    const input: SignalInput = { kind: rating !== undefined ? "thumbs" : "free_text" };
    if (rating !== undefined) input.rating = rating;
    if (text.trim()) input.text = text.trim();
    if (props.surface) input.surface = props.surface;
    if (typeof window !== "undefined") input.path = window.location.pathname;
    if (trap) input.website = trap;
    setStatus("sending");
    const result = await (props.submit ?? ((i) => submitSignal(i, props)))(input);
    setStatus(result.ok ? "sent" : "error");
    if (result.ok) props.onSubmitted?.(input);
  }

  if (status === "sent") {
    return (
      <p data-slot="signal-sent" role="status" className={props.className}>
        {labels.sent}
      </p>
    );
  }
  return (
    <form data-slot="signal" aria-labelledby={titleId} className={props.className} onSubmit={onSubmit}>
      <p id={titleId} data-slot="signal-title">
        {labels.title}
      </p>
      {thumbs ? (
        <div data-slot="signal-thumbs">
          <Button type="button" aria-pressed={rating === 1} onClick={() => setRating(rating === 1 ? undefined : 1)}>
            {labels.up}
          </Button>
          <Button type="button" aria-pressed={rating === -1} onClick={() => setRating(rating === -1 ? undefined : -1)}>
            {labels.down}
          </Button>
        </div>
      ) : null}
      <Textarea
        name="text"
        rows={3}
        value={text}
        maxLength={SIGNAL_TEXT_MAX}
        placeholder={labels.placeholder}
        aria-label={labels.placeholder}
        onChange={(event) => setText(event.target.value)}
      />
      {/* Honeypot: hidden from people and assistive technology, filled by form bots. */}
      <input
        type="text"
        name="website"
        value={trap}
        onChange={(event) => setTrap(event.target.value)}
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        style={{ position: "absolute", left: "-10000px", width: 1, height: 1, opacity: 0 }}
      />
      <Button type="submit" disabled={!canSend}>
        {status === "sending" ? labels.sending : labels.submit}
      </Button>
      {status === "error" ? (
        <p data-slot="signal-error" role="alert">
          {labels.error}
        </p>
      ) : null}
    </form>
  );
}
