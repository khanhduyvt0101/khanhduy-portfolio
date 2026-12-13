# Browser wrapper in a browser

proven in headless Chrome (2026-12-02) with the website's `lib/telemetry.ts`
bundled into a page served as the production origin and a loopback fake ingest: production sends; Do Not Track,
the opt-out switch (and the next load), `preview` and another origin send nothing; the development site sent 0
requests; replay with kit defaults masks all text and inputs, and a product's narrower `maskTextSelector` still
masks `data-watch-mask` and passwords. Not run: Safari/Firefox, a deployed production site.
