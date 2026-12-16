# Standard: blog

Applies to the `blog` job (prompt `blog.md`) and to any agent that writes, refreshes or illustrates a product's
blog post. It narrows `growth.md` rules 2-4 for posts. The procedure, templates and the pre-publish checklist are
in the skill `kit-growth`, `references/blog.md`. Search numbers: `tracking.md` rule 12.

1. Topics come from data, refresh before new. Each run takes the highest-priority `todo` item of the keyword queue
   `docs/seo/keywords.json` (filled weekly by the keywords job; `refresh` items before `new`), and marks it `used`
   with the post slug and date when the post or refresh ships. With no queue file or no `todo` item it falls back
   to the briefing's search numbers (queries at position 8-30, low-CTR and unindexed pages) and writes
   `keyword queue empty` in the run summary, so the keywords job is handed the gap. A query that a page already
   ranks for gets that page improved, never a second page.
   Why: small sites win with a few strong posts; new posts written while older ones sat at position 8-30 earned
   nothing, and two pages on one intent split the clicks.
   Check: the run summary names the queue item (or `keyword queue empty`) and the number that chose the task.

2. Cannibalisation blocks a new post. Before writing, check the target query and 3 variants against the search
   numbers per page and the blog index (titles, slugs). Another URL with impressions for that intent: update it
   instead; two URLs for one intent: merge into the stronger one and redirect the other.
   Check: the evidence (query, URL, position) is in the run summary.

3. At most about 4 new posts per site per month. A post must add something the top results lack (own data, real
   screenshots, a tested procedure, a template or a tool); write that sentence in the front matter first. No
   word-count targets, no near-duplicate templates, no posts made only for a query variant.
   Why: scaled thin content is a spam signal for the whole domain.

4. Answer first. The first 40-80 words answer the query directly; headings are the reader's sub-questions, each
   section opens with a sentence that stands alone; a visible FAQ of 3-6 real questions at the end. Every number
   has a source link or "our data, <date>". A visible author with a bio, Published and Updated dates that match the
   structured data (changed only after a real change), and a disclosure line ("written with AI assistance and
   reviewed by ...; illustrations are AI-generated; screenshots are real").
   Why: answer engines quote the top of a page; trust signals are judged on what the reader sees.

5. Markup in the server HTML. One JSON-LD graph per post: `BlogPosting` (headline, description, author, publisher
   with logo, dates, `image` with 16:9, 4:3 and 1:1 crops of at least 50,000 pixels each), `ImageObject` for the
   hero and key diagrams (caption, size, credit, plus `creator`, `license` and `acquireLicensePage`, which
   Search Console's Image metadata report asks for), `BreadcrumbList`; `FAQPage` only for a visible FAQ; never
   `HowTo`. Self canonical with an absolute URL; title at most 60 characters, description 120-155. Several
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
   about 200 KB for the hero and 100 KB for others; alt text of 10-125 characters in the page language.
   Why: an image the reader cannot learn from is weight; AI-drawn interfaces and fake results mislead readers and
   break search engines' rules on AI content.

7. The host's image command makes and keeps the images. The host may configure one (`autopilot.blog.imageCommand`
   in `kit.config.ts`, else `KIT_BLOG_IMAGE_CMD` in the environment or the host file `/etc/kit/host.env`); the
   runner names it in every blog run's prompt. It generates from the product's brand kit (`brand/`: logo,
   `palette.json`, `style.md`, `style-ref.png`), keeps the raw generator file with its hash, writes the crops and
   web files, and keeps one manifest per post (`images.json`: id, kind, source, prompt, refs, raw path and hash,
   outputs, alt per language, caption, version, status, history). It refuses to generate when the generator's
   plan quota is nearly used up (exit 75: queue the image, a later run retries; never paid credits). No command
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
   Check: `core/autopilot/blog-images.test.ts`, `core/autopilot/blog.test.ts`.
