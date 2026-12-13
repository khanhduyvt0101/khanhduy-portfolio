# Feedback support mail

no real mail was ever sent or received: no domain's email routing was configured to the
Worker, the `EMAIL` binding never sent in production (which headers the host accepts on send, e.g. `References`,
is unproven), `FORWARD_TO` forwarding and real bounce reports were never seen; the MIME reader was tested only on
hand-written plain-text mails (no HTML-only, multipart or non-UTF-8 mail from a real client). Mail cost is not
recorded in cashbook yet.
