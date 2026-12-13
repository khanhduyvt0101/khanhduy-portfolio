# Short video factory: goal, must-haves, pitfalls

For a product whose owner turned on short video (`growth.md` rules 13-16). The kit ships no factory code; the
posting tool and the video tool are the owner's choice (`OPTIONAL-TOOLS.md`). Build only what the product needs.

## Goal
Each short is different enough that the feed does not learn to skip it, tied to visits by its own code, and
judged by what it brought, so the next batch leans towards what worked.

## Must-haves
- **Registry:** structures (result first then rewind, myth vs real, day in the life, before/after, doubter's
  quote, feature demo), hook types, music tracks, sound packs, visual styles, ending layouts. Add entries; never
  hard-code one template.
- **Planner:** weights per factor from measured lift, at least 30% exploration. Gates per account: structure not in
  the last N posts, hook type max 3 in a row, music not in the last 10, sound pack and style not in the last 5,
  ending max 2 in a row, no near-duplicate hook text.
- **Fingerprint per post:** structure, hook type, style, music, sound pack, voice, ending, duration, code, post id.
- **Learning:** weekly, lift per factor = views (and visits) against the median of the same product and platform,
  with a confidence level from the sample size; only confident lifts change weights. Report them in the growth
  review.
- **Rendering:** app UI drawn in code from parts close to the real app; camera pushes in on the active element;
  endings <= ~2 s, varied, about a third with no brand card (call to action and code as a lower third); code on
  screen >= 1.5 s; loudness normalised, true-peak limited with oversampling.
- **Layout check (blocking):** text in the safe area with measured auto-fit for every script used (diacritics,
  CJK), no text over device or mascot, no overlap, no empty device screen; re-plan up to 2 times, then a known-good
  fallback layout. A vision model adds warnings only.
- **Attribution:** one short code per video shown or said as `<domain>/go/<code>` (one lowercase word of 3-16
  letters that is not a channel name like `yt`/`tt`); `utm_content` = post id on every link. The Kit's `/go`
  handler maps the code to `utm_source=video&utm_medium=social&utm_campaign=<campaign>&utm_content=<code>&ref=<code>`
  and sends `link_clicked` (`codes: {campaign}` option names the campaign; `tracking.md` rule 11). Nothing to build.
- **Scheduling:** batch renders (e.g. every 3 days) on the build queue; max 3 posts per account per day; a new
  idempotency key when a post replaces another; after scheduling, list the date range in the posting tool and
  match every slot.

## Pitfalls
- A posting tool can answer success for a post it dropped or deleted: trust the listing, not the reply.
- Reusing the idempotency key of a replaced post makes the tool skip the new one silently.
- Posts for a disconnected account must fail with a reason; a queue that waits forever hides the outage.
- A bug in the posting tool goes to the posting tool; a workaround in the factory hides it from every other user.
- A vision model misreads dark app screens: it passes broken ones and fails good ones.
- Screen recordings look blurry at feed size and age with every app release; code-drawn screens do not.
- Codes on a site whose `/go/` route is not live yet: check production first; a site whose web changes ship only
  with app releases needs its own web release path.
- Rendering on the product host slows the product; use the build queue.
- One day of views is noise: wait for the confidence level before moving weights or stopping a format.
