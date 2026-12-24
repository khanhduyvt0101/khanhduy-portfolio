# Blog playbook (standard `blog.md`)

For the `blog` job and any agent writing, refreshing or illustrating a post. Figures from third-party studies are
correlations, not search-engine rules. Search engines treat AI-assisted text as fine when it is accurate, reviewed
and adds value; mass pages without added value are scaled-content spam.

## 1. Pick the task (data first)

Order per run, one task:
1. **The week's new post** (`blog.md` rule 3): the task in "This run" lists its queue items, best first; else the first of
   `keywords.ts next` in `docs/seo/keywords.json` (the weekly keywords job fills it). When the post or refresh ships,
   set the item's `status: "used"`, `used_by: "<slug>"`, `used_at: "<ISO date>"` in the same commit; an item you reject
   (duplicate intent, no information gain) gets `status: "skipped"` and a `skip_reason`. No item: never guess one.
2. **A refresh, after the floor is met:** the top `refresh` item (it names its `target_url`), else the briefing's `search` section: index check (published 28+ days, no
   impressions), low CTR (many impressions, CTR well below the site), queries at position 8-30 with no page that
   answers them. Write `keyword queue empty` in the run summary so the keywords job is handed the gap.
3. **One page per query.** A query that one of our pages already gets impressions for = improve that page.
   Refresh when clicks fell 30%+ over 90 days, position 5-15 with CTR under the site median (rewrite title,
   description and intro), new queries the post does not answer (add a section or FAQ), or facts, prices, screens
   changed. Update in place; never a new slug for the same intent.
   "CTR well below", concretely: a non-brand query with 200+ impressions in 28 days and a CTR under the floor for
   its position (1-1.5: 14%, 1.6-2.5: 7%, 2.6-3.5: 4.5%, 3.6-5.5: 2.5%, 5.6-8: 1.2%). Look at the live result page
   first (ads or an AI answer above the result lower every CTR), then change title and description only, so the
   result can be read.

Blocking checks before a new post:
- **Cannibalisation:** the target query + 3 variants against search numbers per page and the blog index. Another
  URL with impressions at a similar position: update it. Two URLs for one intent: merge, redirect the weaker.
- **Format lock:** read the top 5 results for the query first. 3+ tools or calculators: a tool page (a proposal for
  the feature job), not a post; 3+ product or pricing pages: improve a product page, not the blog; 3+ forum threads
  or videos: an experience post with real screenshots; mixed: the format of positions 1-3. Two queries whose top 10
  share 3+ URLs are one intent (one page); 0-1 shared URLs are separate pages.
- **Information gain:** one sentence, in the front matter: "what this post adds that the top 5 results don't"
  (our data, our screenshots, a tested workflow, a template or tool). Cannot write it: no post.
- Clusters: 1-3 pillar pages (what the product solves), 6-12
  spoke posts each answering one sub-question; hub before spokes; spokes link up to the hub and to 1-2 siblings.
- Mix: mostly searchable how-to and problem posts, about a third original data or experience, a few experiments.
- Sensitive topics (health, money, grief, academic integrity): sources for every claim, a credentialed reviewer
  where it applies, no advice beyond what the product does.

## 2. Post structure

- H1 matches the query wording, at most 60 characters, one promise. Slug short, lowercase, hyphenated, no year;
  never changed without a redirect.
- **Answer first:** the first 40-80 words answer the query (definition, verdict or the short steps).
- Question-style H2/H3 for the sub-questions; each section opens with a 1-2 sentence answer that stands alone.
  Short paragraphs. Comparison tables in HTML, never as images.
- Shapes by intent (lengths are coverage hints, not targets):

| Intent | Shape |
|---|---|
| Quick how-to / fix | numbered steps, a real screenshot per key step, troubleshooting |
| Guide / pillar | contents list, sections, table, checklist or template |
| Comparison | verdict first (when the other product wins, then when ours does), table, how we tested, honest cons, says which product is ours |
| Template / examples | real examples, fill-in template, tone notes |
| Original data | method, charts, key numbers as one-line quotable stats |

- Comparison and alternatives posts: every claim about another product links its source with the date checked
  (their live pricing page or docs, never memory); at least 3 cases where the other product is the better pick; price
  math at the product's real units (1, 5 and 25 seats, or its real unit); no competitor logos or screenshots of
  their app. A post that names no winner, or where ours loses on every point, is not published.
- Must include one of: own numbers, real screenshots or recordings, a tested procedure, a template, a free tool.
- FAQ: 3-6 real questions (search numbers, support) at the end, visible.
- Product mentions only where the product solves the step; at most one product box and one call to action, as
  plain links: no `utm_*` on links to the site's own pages or app (standard `blog.md` rule 11; a tagged own-site
  click replaces the visitor's real search or referral touch). UTM only on links posted off the site.
- Visible author + bio link, Published and Updated dates equal to the JSON-LD, a disclosure line.
- Internal links: 3-5 per 1,000 words with descriptive anchors (hub, siblings, product page), and edit 2 older posts
  to link to the new one. Sitemap with `lastmod` and image entries; ping the index-now endpoint on publish.
- Only body links count (nav, footer and related-post blocks repeat on every page): a product, pricing or feature
  page needs 3+ body links from posts on its problem. A refresh of a post with impressions adds 1-2 links from its
  upper half to the product page that solves what the post discusses. Vary anchors (one exact anchor at most 3 times
  per site); internal links are never `nofollow`.

## 3. Markup

One JSON-LD `@graph` in the server HTML, built with `kit/core/site` `articleGraphLd` (nodes tied by `@id`:
`<site>/#organization`, `<site>/authors/<id>#person`): `BlogPosting` (headline, description, author Person whose
`url` is the author page `/authors/<id>` and `sameAs` the public profiles, publisher Organization with logo,
datePublished, dateModified, mainEntityOfPage, `image`: the hero's 16:9, 4:3 and 1:1 crops),
`ImageObject` for hero and key diagrams (contentUrl, caption, width, height, creditText, copyrightNotice, creator
Organization, license and acquireLicensePage, e.g. the terms page: Search Console mails about each missing one),
`BreadcrumbList`; `FAQPage` only for a visible FAQ; no `HowTo`; `SoftwareApplication` belongs on product pages.
Docs and changelog pages: `TechArticle`; comparison and landing pages: `Article`. The author page carries
`profilePageLd` and lists the person's posts. Date-only values are fine; never invent a time of day.
Several languages: `/<lang>/blog/<slug>` per language, each page lists every version and itself in `hreflang`
plus `x-default`, canonical in the same language, each version written natively.

## 4. Images

Per post, 3-6 images, each explaining something (about one per 300-500 words of how-to text):

| Kind | Count | Source | Notes |
|---|---|---|---|
| `hero` | 1 | generated, text-free | og:image 1200x630 + the schema crops |
| `diagram` | 1-2 | generated, text-free; labels drawn in code | flows, comparisons, how it works |
| `step` | 0-1 per 2 steps | real screenshot first; generated only for an abstract step | arrows and boxes drawn in code |
| `screenshot` / `real-output` | 1+ whenever the product is shown | real capture | never generated |
| `illustration` | optional | generated | a concept with no screen |

Hard rules: no generated image passed off as a screenshot, a result, a real person or customer; before/after
images are real outputs; no trademarked characters, card art or game logos; for grief topics no photoreal people
(still life, candles, hands, paper); medical diagrams checked or not used; no fake text, UI or badges. Caption
generated images "Illustration (AI-generated)".

**Charts and covers.** Charts come from the real numbers (the query or file named in the claims row) and are drawn
in code in the brand's `palette.json` colours and the site's font: a plotting library's default colours and font
look foreign next to the site. Label axes and units, put the source and date under the chart, keep SVG or WebP
with `width`/`height`. Covers of one site rotate through the palette (background field and accent per post, noted
in the brief) so the blog index never shows a row of same-coloured covers.

**Brand kit** (`brand/` in the product repo, made once): `logo.png`, `palette.json` (3-5 `{name, hex}`), `style.md`
(one paragraph: medium, lighting, line weight, mood, what to avoid), `style-ref.png` (one approved hero). Every
generation gets the same style block and the references, so a product's images look like one set.

**Writing the brief** (the scene only; the image command adds the style block and the no-text rules): hero = one
concrete metaphor for the post's answer, subject in the middle 60% (it is cropped to four ratios); diagram = the
process as N distinct stages left to right with empty label areas; step = one focal object with free space for an
arrow. Generators ignore requested pixel sizes: ask for orientation and a centred composition, crop in code.

**The image command** (standard rule 7): the prompt's "This run" section names it (`blog image command: <cmd>`) or
says there is none. The contract a host's command offers (run `<cmd> --help` for its options):

| Call | Does |
|---|---|
| `<cmd> gen POST_DIR --id ID --kind hero\|diagram\|step\|illustration --prompt SCENE --alt LANG=TEXT ...` | generate, crop, web files, manifest entry (status `draft`) |
| `<cmd> add POST_DIR --id ID --kind screenshot\|real-output --file PNG --alt LANG=TEXT` | a real capture through the same outputs, never tagged AI |
| `<cmd> set POST_DIR ID --overlays JSON` (also `--alt`, `--caption`, `--status`, `--focus`) | text, labels, arrows, logo drawn in code; re-render only |
| `<cmd> edit POST_DIR ID --instruction TEXT` | small change with the current raw as input; same paths, version + 1 |
| `<cmd> regen POST_DIR ID --reason TEXT [--prompt SCENE]` | full redo; same paths, version + 1, history kept |
| `<cmd> approve POST_DIR ID --notes TEXT` | after you looked at the image yourself |
| `<cmd> check POST_DIR --publish` | the image part of the pre-publish gate |

Exit 75 = the generator's plan quota is nearly used (or unknown): stop generating and leave the queue item `todo`: a new
post never ships without its generated hero, the next slot tries again; never retry in a loop. `POST_DIR` is one folder per post beside the content (for example `content/blog/<slug>/`) holding
`images.json` and `raw/`; web files go to the site's public folder for the post (`--out-dir` on the first call).
Look at every generated image before `approve`: subject right, palette on brand, no letters, no artefacts, nothing
misleading. Wrong: `edit` once or twice, then `regen`.

**Boxed runs** (standard rule 10; "This run" says the runner makes the images): no image command in the session.
Write the brief into `.autopilot/result.json` `images`, one entry per image:
`{"post": "<content dir>/<slug>", "out": "<public dir>/<slug>", "lang": "en", "langs": ["en"], "id": "hero",
"kind": "hero", "scene": "<plain words>", "alt": {"en": "..."}, "caption": "Illustration (AI-generated)"}`. Only
`hero` and `illustration`; diagrams as SVG/HTML drawn in code; real captures only when the box can make them
(a real output of a script). Reference each image by id as the site does. The runner makes them before the gate;
the run file has one `[images]` line per id (made, dropped, not made). A refresh never edits `images.json` or
`raw/`: an image to redo gets a new id in the brief. Setup per product: `blog.imageDirs` in kit.config.ts (the
content and public prefixes), host `KIT_BLOG_IMAGE_BINDS`.

**Manifest** `POST_DIR/images.json` (committed with the post; the source of truth for later runs):

```json
{ "post": "<slug>", "lang": "en", "langs": ["en"], "out_dir": "<relative path to the public folder>",
  "brand_kit": "brand@<commit>", "images": [{
    "id": "hero", "kind": "hero", "source": "generated|screenshot|real-output", "brief": "<scene>",
    "prompt": "<full prompt incl. style block>", "refs": ["brand/logo.png"], "model": "<model>", "seed": null,
    "generator_session": "<session id>", "generated_at": "<ISO>", "raw": "raw/hero-v2.png",
    "raw_sha256": "<hex>", "c2pa_in_raw": true, "overlays": [{"type": "text", "text": "...", "pos": "bottom-left"}],
    "outputs": {"og": "...-og.jpg", "x16x9": "...", "x4x3": "...", "x1x1": "...", "w480": "...", "w1600": "..."},
    "dims": {"og": [1200, 630]}, "src": "<1200w fallback>", "alt": {"en": "..."},
    "caption": "Illustration (AI-generated)", "digital_source_type": "trainedAlgorithmicMedia", "version": 2,
    "cache_bust": "v2", "status": "draft|approved|published|needs-regen|retired",
    "review": {"by": "vision+agent", "notes": "...", "raw_sha256": "<hex>"},
    "history": [{"version": 1, "raw": "raw/hero-v1.png", "reason": "palette off"}] }]}
```

Use the outputs as `<picture>`/`<img srcset>` with `width`/`height` from `dims`, append `?v=<cache_bust>` to the URLs, the
hero eager with `fetchpriority="high"`, the rest `loading="lazy" decoding="async"`. Alt: what the image shows and
why it matters for the post, 10-125 characters, page language, no "image of"; decorative = `alt=""`.

**Later runs:** set `status: "needs-regen"` + a reason (`set --status needs-regen --reason ...`) when an image is
wrong or dated; the next run edits or regenerates only that id. Text changes need only `set --overlays`. Re-capture
screenshots listed in manifests after a release changes those screens.

## 5. Pre-publish checklist (fail = do not publish)

Content
- [ ] Task source logged: queue item id, or `keyword queue empty` + the search number; cannibalisation evidence.
- [ ] Information-gain sentence in the front matter; the post has own data, a real screenshot, a template or a tool.
- [ ] Answer within the first 80 words; one H1; no skipped heading levels.
- [ ] Every number sourced or "our data, <date>"; external links answer 200.
- [ ] No filler phrasing, no invisible Unicode; facts checked against the product's docs and changelog.
- [ ] Byline + bio link to the author page; visible dates equal the JSON-LD; disclosure line; at most 3 product
      mentions + 1 CTA.
- [ ] Second look done when the run has an advisor (standard rule 13): its points checked, applied or rejected, rated.
Markup
- [ ] Title <= 60, description 120-155, unique slug, self canonical (absolute).
- [ ] hreflang both ways + `x-default` when multilingual; canonical in the same language.
- [ ] JSON-LD parses; one `@graph` with BlogPosting (headline, Person author with `@id` and url, dates, 3 image
      ratios >= 50,000 px), BreadcrumbList, Organization; no HowTo.
- [ ] Tables: first column has a header, row labels are `<th scope="row">`; every `<img>` has width/height.
- [ ] >= 3 internal links in and out (hub, product page); sitemap entry with lastmod and image; index-now pinged.
- [ ] The page renders its main content without JavaScript and is indexable.
Images
- [ ] 3-6 images with the kinds above; every generated one in the manifest with prompt, refs, raw + hash, approved
      after you looked at it.
- [ ] `<cmd> check POST_DIR --publish` passes (no baked text, sizes, alt per language, metadata, captions); its
      result line is in the run summary. No image command: real captures + the OG image, alt on each.
- [ ] og:image 1200x630 + og:image:alt; `twitter:card=summary_large_image` + `twitter:title`/`description`/`image`;
      descriptive hyphenated file names.
- [ ] After the deploy: an in-site click from the blog index opens the post (React Router: its `.data` URL answers
      200; `site-health.ts` `client-nav`), and the post has no `meta`/`headings`/`images` lines.

## 6. Monthly refresh and prune

For posts older than 60 days, compare 90 days with the 90 before: refresh by the rules in section 1; merge two
posts on one intent into the stronger (redirect); a post with under 10 impressions in 12 months, no links and no
product role is improved, merged or removed (or `noindex` if readers still need it). Fact drift: after a release
that changed a price, limit, plan or feature name, search the content dir for the old value (fixed string, then
read each hit: the same number can mean something else) and fix every page that states it in one refresh. Judge changes after core
search updates over 1-2 update cycles, not weeks.

## 7. Changelog pages (standard rule 12)

- Source: the release notes the release job writes, plus one headline and a two-line summary per version (the
  release prompt asks for them). Headline = the main user-facing change in plain words, about 45 characters at most.
- `/changelog`: newest first, date + headline + summary, each linking its page and the docs page of what changed.
  `/changelog/<version>`: title `<headline> · <product> <version>` (<= 60), H1 = headline, version and date under it,
  the notes, previous/next release links, a "Related docs" line. `TechArticle` + `BreadcrumbList`
  (`articleGraphLd` `type: "TechArticle"`), sitemap `lastmod` = release date; the index's `lastmod` = newest release.
- Thin patch releases (only internal fixes) fold into the next real release's page; do not pad them.
- Raw notes (`/releases/<v>`, `.md`) stay reachable for tools: `X-Robots-Tag: noindex` + `Link: <changelog page>;
  rel="canonical"`, never in the sitemap. A manifest other tools read (`latest.json`) stays byte-stable.
- React Router: loaders read the slug or version from params (or the path with `.data` stripped): in-site clicks
  request `<path>.data`, and a loader that parses `request.url` as-is answers 404 there while a full load works.
