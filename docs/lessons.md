# Lessons

One imperative line per lesson, with its reason. Replace stale lines; at most 60 lines.
Rules: `kit/core/docs/standards/working-style.md` 21-25.

- Add a new media/image source kind (blob:, data:) to `contentSecurityPolicy` in `packages/website/workers/app.ts` with the code that needs it: the built Worker enforces the CSP, so the den `<video>` fallback failed silently without `media-src blob:`.
