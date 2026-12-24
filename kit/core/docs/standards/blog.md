# Standard: blog

Applies to the `blog` job (prompt `blog.md`) and to any agent that writes, refreshes or illustrates a product's
blog post. It narrows `growth.md` rules 2-4 for posts. The procedure, templates and the pre-publish checklist are
in the skill `kit-growth`, `references/blog.md`. Search numbers: `tracking.md` rule 12.

1. The week's new post first, its topic from data. A run does one task. While this week's floor of new posts is not live
   (rule 3) that task is a new post; refreshes and extra posts come after it. The topic is the best `new` item of the
   keyword queue `docs/seo/keywords.json` that passes the keyword rule (`growth.md` rule 17); the item is marked `used`
   with the post slug and date when the post ships. No usable item: the keywords job starts at once and the next slot
   writes; a keyword is never guessed. A refresh takes a `refresh` item, else the briefing's search numbers (queries
   at position 8-30, low-CTR and unindexed pages). A query that a page already ranks for gets that page improved,
   never a second page.
   Why: "refresh before new" let sites go weeks without a new post while every slot was spent on old pages; a topic
   without real search numbers earned nothing.
   Check: the run summary names the queue item and the number that chose it.

2. Cannibalisation blocks a new post. Before writing, check the target query and 3 variants against the search
   numbers per page and the blog index (titles, slugs). Another URL with impressions for that intent: update it
   instead; two URLs for one intent: merge into the stronger one and redirect the other.
   Check: the evidence (query, URL, position) is in the run summary.

3. A floor every week, counted on the live site. `autopilot.blog.weekly` in `kit.config.ts` sets `new` (the floor per ISO
   week, UTC), `extra` (only with a keyword that passes), `refresh` and `maxDifficulty`; a person changes the numbers.
   A post counts when its URL is in the live sitemap under the blog path and was not there before, it answers 200
   without a redirect, is its own canonical, has no noindex, its `BlogPosting` is dated in this week, and its hero is
   reachable and an approved generated image. A merge or a `used` item does not count; a translation is no new post; a
   site that cannot be read is unknown, never met. Schedule one slot early in the week and catch-up slots (about
   Thursday and Saturday): the precheck ends them at no cost once the floor is met. A merged post that is not live is
   released again by the next slot, one that is live but does not count is repaired, a failed gate or a used-up image
   quota leaves the item for the next slot. A product still below on Sunday is one `kit-sla` item.
   A post must add something the top results lack (own data, real
   screenshots, a tested procedure, a template or a tool); write that sentence in the front matter first. No
   word-count targets, no near-duplicate templates, no posts made only for a query variant.
   Why: scaled thin content is a spam signal for the whole domain; merged posts that never went live read as done.
   Check: `bun kit/core/autopilot/src/blog-week.ts report`.

4. Answer first. The first 40-80 words answer the query directly; headings are the reader's sub-questions, each
   section opens with a sentence that stands alone; a visible FAQ of 3-6 real questions at the end. Every number
   has a source link or "our data, <date>". A visible author with a bio, Published and Updated dates that match the
   structured data (changed only after a real change), and a disclosure line ("written with AI assistance and
   reviewed by ...; illustrations are AI-generated; screenshots are real"). The author is a real person with an
   author page on the site (`/authors/<id>`: name, the same one-line bio, public profiles, the list of their posts);
   only public profile data, never a private address.
   Why: answer engines quote the top of a page; trust signals are judged on what the reader sees.

5. Markup in the server HTML. One JSON-LD graph per post (`kit/core/site` `articleGraphLd`, nodes tied by `@id`):
   `BlogPosting` (headline, description, author = a `Person` whose `url` is the author page and `sameAs` the public
   profiles, publisher = the `Organization` with logo, dates, `image` with 16:9, 4:3 and 1:1 crops of at least 50,000
   pixels each); docs and changelog pages use `TechArticle`, comparison pages `Article`. `ImageObject` for the
   hero and key diagrams (caption, size, credit, plus `creator`, `license` and `acquireLicensePage`, which
   Search Console's Image metadata report asks for), `BreadcrumbList`; `FAQPage` only for a visible FAQ; never
   `HowTo`. Self canonical with an absolute URL; title at most 60 characters, description 120-155; `twitter:title`,
   `twitter:description` and `twitter:image` next to Open Graph. The sitemap's `lastmod` is the post's Updated date
   (the same as `dateModified`), never the build date: IndexNow re-sends only URLs whose `lastmod` grew. Several
   languages: one URL per language, `hreflang` both ways plus `x-default`, canonical in the same language, slug,
   alt text and image file names translated.
   Check: the site's post test or the pre-publish checklist (skill reference) passes.

6. Every post has 3-6 images that each explain something. One hero (also the `og:image`, 1200x630, text-free),
   1-2 diagrams, step images where a step is abstract, and at least one real screenshot or real output whenever
   the product is shown. Generated images are text-free; every word, label, arrow and logo is drawn on top in code,
   so wording changes without a new image and accents render right. Product screens, results, people and
   trademarked characters or logos are never generated: use real captures. Generated images are captioned as
   AI-generated and carry the IPTC digital source type `trainedAlgorithmicMedia` in their metadata; real captures
   never do. WebP at several widths with `width`/`height`, the hero eager with high fetch priority, the rest lazy,
   about 200 KB for the hero and 100 KB for others; alt text of 10-125 characters in the page language (longer
   detail goes into the caption). Charts are drawn in code from the real numbers, in the brand's `palette.json`
   colours and the site's font (never a plotting library's default colours), with a source line and a claims row
   per number. Covers of one site rotate through the palette's colours so an index never shows a row of identical
   covers. Tables give the first column a header and mark row labels as row headers (`<th scope="row">`).
   Why: an image the reader cannot learn from is weight; AI-drawn interfaces and fake results mislead readers and
   break search engines' rules on AI content.

7. The host's image command makes and keeps the images. The host may configure one (`autopilot.blog.imageCommand`
   in `kit.config.ts`, else `KIT_BLOG_IMAGE_CMD` in the environment or the host file `/etc/kit/host.env`); the
   runner names it in every blog run's prompt. It generates from the product's brand kit (`brand/`: logo,
   `palette.json`, `style.md`, `style-ref.png`), keeps the raw generator file with its hash, writes the crops and
   web files, and keeps one manifest per post (`images.json`: id, kind, source, prompt, refs, raw path and hash,
   outputs, alt per language, caption, version, status, history). It refuses to generate when the generator's
   plan quota is nearly used up (exit 75: queue the image, a later run retries; never paid credits). With a weekly floor (rule 3)
   the generated hero is part of a new post: the runner stops one without it before the gate. No command
   configured: real screenshots, real outputs and the code-drawn OG image only, and the run does not fail.
   Why: the owner wants every post illustrated and every image editable later from what is in the repo.

8. Later runs fix images in place. An image that is wrong, dated or off-brand gets `needs-regen` with a reason in
   the manifest; a run edits it (small change, the old raw as input) or regenerates it (full redo), which keeps
   every output path, bumps the version and records the history; wording changes only re-render the overlays.
   Re-capture screenshots after a release changes the screens they show.

9. Nothing publishes past a failed gate. Before a post or refresh ships, the pre-publish checklist (skill
   reference) passes: content, markup and the image command's check of the post (manifest valid, files present,
   sizes, alt per language, no text baked into generated images, metadata present, every generated image looked
   at and approved; runner-made images of rule 10: approved by the runner's checks). A failure is fixed in the run or
   the post waits.
   Check: the run summary carries the image check's result line.

10. A boxed blog run gets its images from the runner. The image command drives a generator on the operator's login,
   so it never runs in the box: the session writes the post and an image brief (`result.json` `images`: post and
   web folder under the job's `blog.imageDirs`, id, kind `hero` or `illustration`, a scene of plain words, alt per
   language, optional caption and text/arrow/box overlays; at most 6), and draws diagrams in code. After the session
   and before the gate the runner checks every field (folders, shapes, sizes, control and bidi characters, runner
   secrets, canaries), refuses briefs of a run that changed a `brand/` folder or the post's `images.json`/`raw/`,
   checks the tree out at the run's head with hooks and filters off, asks the command's `quota` first (exit 75 = none
   this run), and runs `gen`, `check` and `approve` in a transient unit (read-only system, empty home with only the
   host's `KIT_BLOG_IMAGE_BINDS`, writable only its work folder, `KIT_BLOG_IMAGE_RUNNER=1`). An image stays only when
   the command's check passes with OCR (no baked text); its approval is recorded as runner checks, never as a look.
   Only new image files and the post's manifest are committed onto the run branch; then the normal gate, second
   check, merge and deploy run. Caps: 6 per run, 12 per product per UTC day, 420 s per image, 900 s per run. An image
   not made is left out (the gate's fix round drops its reference; a later run asks again).
   Why: the blog jobs ran unboxed only because the session drove the generator; the brief is session text, so only
   deterministic code reads it, and the generator sees nothing but a fixed template around plain words.
   Check: `host/autopilot/blog-images.test.ts`, `host/autopilot/blog.test.ts`.

11. Links inside the site carry no UTM tags. Calls to action, product boxes, banners and body links from a post to
   another page of the same site (or another host of its domain, such as the app's sign-up) are plain links; `utm_*`
   tags go only on links placed off the site (`attribution.md` rule 1). Which post sent a visitor to sign up is read
   from the page path in watch, not from tags.
   Why: a tagged own-site click is counted as a new visit source and replaces the visitor's real first or last touch
   (search, a referral), so search traffic is reported as `blog` and the post that ranked earns no credit.
   Check: `site-health.ts` reports `internal-utm` (`host/autopilot/site-health.test.ts`).

12. Releases get human changelog pages. A site whose product ships versions renders its release notes as HTML:
   `/changelog` (newest first: date, a one-line headline, a two-line summary) and `/changelog/<version>`. The
   headline names the main user-facing change ("Signed updates for every download"), not the version; the page
   title is `<headline> · <product> <version>` within 60 characters, the H1 the headline with version and date
   beneath, `TechArticle` + `BreadcrumbList` markup with `datePublished` = the release date, sitemap `lastmod` the
   same date. Each page links its previous and next release and the docs pages of what changed. A patch with only
   internal fixes joins the next real release's page instead of its own thin page. Raw notes (`.md`, `/releases/
   <version>`) stay machine twins: `X-Robots-Tag: noindex` plus `Link: <the changelog page>; rel="canonical"`
   (`kit/core/site` `noindexTwins` with a map). The release job writes the headline and summary with the notes.
   Why: a version-numbered page answers no search; feature-named entries are what competitors' changelogs rank for,
   and dated changes keep AI answers about the product current.
   Check: the site's changelog test; live `site-health.ts` (`twin-canonical`, `meta`).

13. A second look before a page ships. When the host offers an advisor (`product-decisions.md` rule 8; the blog job
   has it by default), a new post, a comparison page or a rewritten page gets one critique of the draft before it
   ships: does the title match the query's intent, does the first screen answer it, is every claim sourced, which
   internal links are missing. Verify each point, apply what holds, rate the call. After the deploy the run reads
   the live page's `site-health.ts` lines (`meta`, `headings`, `images`, `client-nav`) and fixes them.
   Why: in a review of a twelve-page content release, the critique found two pages whose title missed the query
   and a dozen missing hub links that every automated check had passed.
