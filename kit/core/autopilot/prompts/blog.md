# Job: one search task

Do ONE task that most improves how searchers find the product's site, then stop. Rules:
`kit/core/docs/standards/growth.md` (rules 1-4). Fewer, better pages beat many thin ones.

1. Topic first from the keyword queue, then from the search numbers (`kit/core/docs/standards/blog.md` rules 1-3;
   playbook and pre-publish checklist: skill `kit-growth`, `references/blog.md`):
   - **Keyword queue** `docs/seo/keywords.json` (the weekly keywords job fills it): take the `todo` item with the
     highest `priority`, `action: "refresh"` items before `"new"` (a refresh item names its page in `target_url`).
     Check the target query and 3 variants against the search numbers per page and the blog index first: if
     another of our pages already serves that intent, improve that page instead of writing a new one. When the post
     or refresh ships, set the item's `status: "used"`, `used_by: "<slug>"` and `used_at` in the same commit; an
     item you reject gets `status: "skipped"` and a `reason`. Then go to step 3.
   - **No queue file or no `todo` item:** write `keyword queue empty` in the run summary (the keywords job picks it
     up) and read the search numbers in the briefing (section `search`): low-CTR pages, queries at position 8-30
     and sitemap pages without impressions, from 28 days of clicks, impressions, CTR and average position
     (collected into watch by a script). When the briefing has none, do the queue task in step 2 and do not look
     for them elsewhere.
2. Pick the first task that applies, in this order (refresh before new; at most about 4 new posts per site per
   month):
   - **Index check:** a page published 28 or more days ago that has no impressions, or that the briefing marks not
     indexed. Improve it if its topic has demand, else merge it into the stronger page on the same topic (redirect
     the old URL) or remove it (and its sitemap entry). Several thin pages on one topic: merge them into one.
   - **Low CTR:** a page with many impressions and a CTR well below the site's average. Rewrite its title and
     description to match what its top queries ask, and make the first paragraph answer it.
   - **Rank 8-30:** a query where the site sits at position 8 to 30. Strengthen the page that ranks for it: answer
     the query fully, add facts, examples and internal links from related pages. Write a new page only when no
     page fits the query.
   - **Queue:** the next topic from the content queue in the briefing (skip topics already published; check the
     content dir).
   Bulk pages from a template only when each page has its own data. Never change a URL that has clicks without a
   redirect.
3. Write for the reader the briefing names. Facts come from the product or a source you link; name only what the
   running version does. No filler, no keyword stuffing.
4. Follow the content format of the site package (`AGENTS.md` there): front matter, images, internal links,
   sitemap. Images (`blog.md` rules 6-9): a new post gets 3-6 that each explain something: one text-free hero
   (also the og:image), 1-2 diagrams, and a real screenshot or real output wherever the product is shown. Product
   screens, results and people are never generated; all text, labels and logos are drawn in code.
   - **"This run" names a blog image command:** call its `gen` per generated image (`add` for a real capture)
     with one folder per post (`POST_DIR`, e.g. `<content dir>/<slug>/`, holding `images.json` and `raw/`;
     `--out-dir` = the site's public folder for the post on the first call), a scene brief, and alt text for every
     page language. Look at each generated image yourself, then `approve`, `edit` or `regen` it. A refresh fixes
     the post's images marked `needs-regen` and re-captures screenshots of changed screens. Exit 75 = the
     generator's quota is nearly used: stop generating, say so in the summary, never retry in a loop. Before you
     commit (with `images.json`, `raw/` and the image files), its `check POST_DIR --publish` passes; put its result
     line in the summary.
   - **"This run" says the runner makes the images (a boxed run):** do not call any image command; put the brief
     in `result.json` `images` as that line says (hero/illustration scenes, alt per language), draw diagrams in code
     and reference the images by id. The runner makes and checks them before the gate (`blog.md` rule 10).
   - **"none":** real screenshots or real outputs and the site's OG image only, alt text on each; this never fails
     the run.
   Build the site package once to check the page renders.
   Second look (`blog.md` rule 13): when "This run" names a second-opinion advisor, ask it once for a critique of the
   draft (does the title match the query's intent, does the first screen answer it, unsourced claims, missing
   internal links), apply what holds after you checked it, and rate the call. Markup and links: one JSON-LD graph
   (`kit/core/site` `articleGraphLd`, author = the person's author page), sitemap `lastmod` = the Updated date, no
   `utm_*` on own-site links. Count before you commit: title at most 60 characters, meta description 50-155,
   every alt (cover alt too: listing cards show it on other pages) at most 125; the daily search-health check reads
   every page of the sitemap. When the briefing lists `site-health` lines for a page you touched (`meta`,
   `headings`, `images`, `client-nav`), fix them in this run.
5. Commit as `content: <slug>` (new or rewritten page), `content: merge <slug>` or `content: remove <slug>`.
   In `.autopilot/result.json` `summary` name the task, the page and the number that chose it ("CTR 0.4% on
   1,200 impressions", or "queue: no search numbers").
