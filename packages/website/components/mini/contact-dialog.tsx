import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { CONTACT_LIMITS, CONTACT_TOPICS } from "~/lib/contact.ts";

/**
 * "Send a message": a button in the footer contact block and the native modal `<dialog>` it opens (the browser traps
 * focus, Esc closes, the page behind is inert; focus goes back to the button on close). The form posts JSON to
 * `POST /api/contact` (app/routes/api-contact.ts), which forwards it to the kit feedback service. Limits are shared
 * with the route (lib/contact.ts). `website` is a honeypot hidden from people; `elapsed_ms` lets the route drop
 * messages sent faster than a person could type them. Typed text survives closing, reopening and errors.
 */

/**
 * Keeps the open sheet inside the visible part of the page. iOS Safari lays the modal out against the layout viewport
 * and slides the keyboard over it, which hid the bottom of the form and the Send button; here the sheet's bottom
 * margin and height follow `visualViewport` (CSS `--kb`, `--vvh`, read in footer.css) and the focused field stays in
 * view. Returns the clean-up.
 */
function followViewport(d: HTMLDialogElement): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  let raf = 0;
  const update = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      if (kb > 0) d.style.setProperty("--kb", `${kb}px`);
      else d.style.removeProperty("--kb");
      d.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
      const field = document.activeElement;
      if (kb > 0 && field instanceof HTMLElement && d.contains(field)) field.scrollIntoView({ block: "nearest" });
    });
  };
  update();
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
  return () => {
    cancelAnimationFrame(raf);
    vv.removeEventListener("resize", update);
    vv.removeEventListener("scroll", update);
    d.style.removeProperty("--kb");
    d.style.removeProperty("--vvh");
  };
}

type State = { kind: "idle" } | { kind: "sending" } | { kind: "sent" } | { kind: "error"; message: string };

const FAILED = "Couldn't send. Please email me instead.";

export function ContactDialog(): ReactNode {
  const ids = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const openedAt = useRef(0);
  const scrollAt = useRef(0);
  const stopViewport = useRef<() => void>(() => {});
  const [state, setState] = useState<State>({ kind: "idle" });
  const [message, setMessage] = useState("");
  const sent = useRef(false);
  sent.current = state.kind === "sent";

  const open = () => {
    const d = dialog.current;
    if (!d || d.open) return;
    openedAt.current = Date.now();
    if (state.kind !== "sending") setState({ kind: "idle" });
    scrollAt.current = window.scrollY;
    d.showModal();
    stopViewport.current = followViewport(d);
    // Start in the first empty field (the browser would focus the close button). Not on touch screens: the keyboard
    // would jump up while the sheet slides in and cover half of it; there the visitor taps the field they want.
    if (matchMedia("(pointer: coarse)").matches) return;
    const first = [...d.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input[required], textarea")].find(
      (field) => !field.value,
    );
    first?.focus();
  };
  /** After any close (button, backdrop, Esc): focus back on the opener; a sent message leaves a fresh form. */
  const afterClose = useRef(() => {});
  afterClose.current = () => {
    stopViewport.current();
    stopViewport.current = () => {};
    // iOS scrolls the page under the sheet to bring a focused field above the keyboard: put the page back.
    opener.current?.focus({ preventScroll: true });
    if (Math.abs(window.scrollY - scrollAt.current) > 1)
      window.scrollTo({ top: scrollAt.current, behavior: "instant" });
    if (!sent.current) return;
    sent.current = false;
    form.current?.reset();
    setMessage("");
    setState({ kind: "idle" });
  };
  const close = () => {
    const d = dialog.current;
    if (!d?.open) return;
    d.close();
    afterClose.current();
  };

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    // Esc closes natively; the close event then runs the same clean-up (a second run is harmless).
    const onClose = () => afterClose.current();
    d.addEventListener("close", onClose);
    return () => {
      d.removeEventListener("close", onClose);
      stopViewport.current();
    };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const f = event.currentTarget;
    if (state.kind === "sending" || !f.reportValidity()) return;
    const data = new FormData(f);
    setState({ kind: "sending" });
    try {
      const response = await fetch("/api/contact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: data.get("name"),
          email: data.get("email"),
          topic: data.get("topic"),
          message: data.get("message"),
          website: data.get("website"),
          elapsed_ms: Date.now() - openedAt.current,
        }),
      });
      const body = (await response.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
      if (response.ok && body?.ok) setState({ kind: "sent" });
      else setState({ kind: "error", message: body?.message || FAILED });
    } catch {
      setState({ kind: "error", message: FAILED });
    }
  };

  const sending = state.kind === "sending";
  const titleId = `${ids}-title`;
  const count = message.trim().length;

  return (
    <>
      <button
        aria-haspopup="dialog"
        className="foot-send"
        data-analytics-cta="contact:Form"
        onClick={open}
        ref={opener}
        type="button"
      >
        Send a message
        <svg
          aria-hidden="true"
          fill="none"
          height="16"
          stroke="currentColor"
          strokeWidth="2"
          viewBox="0 0 24 24"
          width="16"
        >
          <path d="M5 12h14m0 0-6-6m6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      <dialog
        aria-labelledby={titleId}
        className="contact"
        onCancel={(e) => {
          // Esc waits while a message is on its way.
          if (sending) e.preventDefault();
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget && !sending) close();
        }}
        ref={dialog}
      >
        <div className="contact-panel">
          <div className="contact-head">
            <div>
              <p className="foot-kicker">Say hello</p>
              <h2 className="contact-title" id={titleId}>
                {state.kind === "sent" ? "Message sent" : "Send me a message"}
              </h2>
            </div>
            <button aria-label="Close" className="contact-x" disabled={sending} onClick={close} type="button">
              <svg
                aria-hidden="true"
                fill="none"
                height="18"
                stroke="currentColor"
                strokeWidth="2"
                viewBox="0 0 24 24"
                width="18"
              >
                <path d="M6 6l12 12M18 6 6 18" strokeLinecap="round" />
              </svg>
            </button>
          </div>

          {state.kind === "sent" ? (
            <div className="contact-done" role="status">
              <span aria-hidden="true" className="contact-check">
                <svg fill="none" height="22" stroke="currentColor" strokeWidth="2.2" viewBox="0 0 24 24" width="22">
                  <path d="m5 12.5 4.5 4.5L19 7.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
              <p>Thanks, I'll reply soon.</p>
              <button autoFocus className="foot-send" onClick={close} type="button">
                Close
              </button>
            </div>
          ) : (
            <form className="contact-form" onSubmit={submit} ref={form}>
              <div className="contact-row">
                <label className="contact-field">
                  <span>Name</span>
                  <input autoComplete="name" maxLength={CONTACT_LIMITS.name} name="name" required type="text" />
                </label>
                <label className="contact-field">
                  <span>Email</span>
                  <input autoComplete="email" maxLength={CONTACT_LIMITS.email} name="email" required type="email" />
                </label>
              </div>
              <label className="contact-field">
                <span>Topic</span>
                <select defaultValue={CONTACT_TOPICS[0]} name="topic">
                  {CONTACT_TOPICS.map((topic) => (
                    <option key={topic} value={topic}>
                      {topic}
                    </option>
                  ))}
                </select>
              </label>
              <label className="contact-field">
                <span>Message</span>
                <textarea
                  aria-describedby={`${ids}-count`}
                  maxLength={CONTACT_LIMITS.messageMax}
                  minLength={CONTACT_LIMITS.messageMin}
                  name="message"
                  onChange={(e) => setMessage(e.target.value)}
                  required
                  rows={5}
                  value={message}
                />
              </label>
              {/* Honeypot: hidden from people and assistive tech; bots that fill every field reveal themselves. */}
              <div aria-hidden="true" className="contact-trap">
                <label>
                  Website
                  <input autoComplete="off" name="website" tabIndex={-1} type="text" />
                </label>
              </div>
              <div className="contact-foot">
                <p
                  className="contact-count"
                  data-low={count > 0 && count < CONTACT_LIMITS.messageMin}
                  id={`${ids}-count`}
                >
                  {count} / {CONTACT_LIMITS.messageMax}
                  {count > 0 && count < CONTACT_LIMITS.messageMin ? ` (at least ${CONTACT_LIMITS.messageMin})` : ""}
                </p>
                <button aria-busy={sending} className="foot-send" disabled={sending} type="submit">
                  {sending ? <span aria-hidden="true" className="contact-spin" /> : null}
                  {sending ? "Sending..." : "Send"}
                </button>
              </div>
              <p aria-live="polite" className="contact-error" role="alert">
                {state.kind === "error" ? state.message : ""}
              </p>
            </form>
          )}
        </div>
      </dialog>
    </>
  );
}
