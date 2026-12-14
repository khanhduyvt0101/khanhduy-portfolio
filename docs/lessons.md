# Lessons

One imperative line per lesson, with its reason. Replace stale lines; at most 60 lines.
Rules: `kit/core/docs/standards/working-style.md` 21-25.

- Screen shots (`public/mini/shots/`): take them from the full-size originals (App Store `screenshotUrls` with
  `/4000x4000bb.png`, the site's own render at 2x), never re-compress a small copy; a 960 px, 13 KB WebP looked blurry on
  the display.
- Headless Chrome QA of the desk: its slow frames drop the dynamic resolution, so pin a virtual 60 fps clock
  (patch `requestAnimationFrame` + `performance.now`) and load each URL fresh (a hash-only change keeps the old page).
