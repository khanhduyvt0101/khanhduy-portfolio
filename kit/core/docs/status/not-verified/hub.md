# Hub

server and UI run in production since 2026-12-06; older notes below. Watch's UI and cashbook's
dashboard are gone from the kit (P7, note 0.1.0-098); live hosts keep running their old UIs until the cut (P10). Watch's `GET /v1/metrics` and monitor alerts (P2a) ran on loopback only: no collector writes `metric`
events yet and no alert went to a real chat sink.
