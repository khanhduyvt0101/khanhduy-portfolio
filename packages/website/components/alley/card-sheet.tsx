import { AnimatePresence, m } from "motion/react";
import { type ReactNode, useEffect, useRef } from "react";
import type { AlleyApp } from "~/components/alley/data.ts";
import { StampCard } from "~/components/alley/stamp-card.tsx";
import type { StatusApp } from "~/lib/status.ts";

/**
 * The stamp as a dialog: a centred card on wide screens, a bottom sheet on phones (CSS). Escape, the backdrop and
 * the close button close it; focus moves into it and back to the house that opened it.
 */
export function CardSheet({
  app,
  live,
  stale,
  onClose,
}: {
  app: AlleyApp | null;
  live: StatusApp | undefined;
  stale: boolean;
  onClose: () => void;
}): ReactNode {
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!app) return;
    closeRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key !== "Tab" || !panelRef.current) return;
      const items = panelRef.current.querySelectorAll<HTMLElement>("a[href], button");
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [app, onClose]);

  return (
    <AnimatePresence>
      {app ? (
        <div className="sheet-root" key="sheet">
          <m.div
            animate={{ opacity: 1 }}
            className="sheet-backdrop"
            exit={{ opacity: 0 }}
            initial={{ opacity: 0 }}
            onClick={onClose}
            transition={{ duration: 0.3 }}
          />
          <m.div
            animate={{ opacity: 1, y: 0, rotate: 0 }}
            aria-labelledby={`${app.id}-title`}
            aria-modal="true"
            className="sheet"
            drag="y"
            dragConstraints={{ top: 0, bottom: 0 }}
            dragElastic={{ top: 0, bottom: 0.6 }}
            dragListener={false}
            exit={{ opacity: 0, y: 60, transition: { duration: 0.22 } }}
            initial={{ opacity: 0, y: 80, rotate: -1.5 }}
            ref={panelRef}
            role="dialog"
            transition={{ type: "spring", stiffness: 210, damping: 26 }}
          >
            <span aria-hidden="true" className="sheet-grip" />
            <button aria-label="Close" className="sheet-close" onClick={onClose} ref={closeRef} type="button">
              <svg aria-hidden="true" height="18" viewBox="0 0 18 18" width="18">
                <path d="M3 3l12 12M15 3L3 15" stroke="currentColor" strokeLinecap="round" strokeWidth="2" />
              </svg>
            </button>
            <StampCard app={app} headingId={`${app.id}-title`} live={live} stale={stale} />
          </m.div>
        </div>
      ) : null}
    </AnimatePresence>
  );
}
