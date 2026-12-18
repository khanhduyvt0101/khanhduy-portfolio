---
name: kit-ui
description: Use when building or changing any UI: web, mobile, desktop, email.
---

# kit-ui

Use for any screen, page, component, email or store asset. Distilled from three months of an owner's corrections
to agents across web apps, landing pages, dashboards, iOS/Android and macOS/Windows apps. The bar: useful, clean,
not confusing, looks finished. The owner reviews by looking, so the work is judged on the rendered result.

## 1. Before you build

1. Read the product's `DESIGN.md` (create it on the first UI change: tokens for colour in OKLCH, type, radius,
   spacing; a few named rules; a Do/Don't list). One typeface (plus at most a mono for one job), one meaning per
   brand colour, light and dark from one token set.
2. Start from a good existing template or component, then customise. Never hand-roll the look:
   - web: shadcn components and blocks (existing component -> variant -> semantic token; no raw palette colours,
     no `dark:` overrides, `gap` not `space-*`); a library's stock UI when it has one (auth card, store badges);
     registry components (shadcn or another registry) install into the `components.json` `ui` directory, one
     subfolder per other registry, and stay as published; your own components go elsewhere;
   - new web apps with accounts: the upstream Better Auth UI blocks (shadcn registry) for sign-in, sign-up and
     account screens; never copy another product's auth screens;
   - SwiftUI / Compose: current system components and the platform's own patterns first.
   shadcn components stay product-owned (no shared UI package, no private registry). The kit owns only the token
   contract: the `theme.css` variable names (`--background`, `--foreground`, `--primary`, `--muted`, `--border`,
   `--radius`, ...) that pack blocks read; keep those names when you restyle. On a shadcn refresh record the
   upstream revision and review local hooks, providers and translations before overwriting a component.
3. Name one or two reference products the user already likes for this kind of surface and learn their structure.
   Learn, do not clone: keep your own wording and brand.
4. Pick the mode: app screens are for doing (scanable, familiar, calm); marketing pages are for convincing. In
   the web pack, app screens live in `packages/client` and marketing pages in `packages/website`.

## 2. Layout and content

- Show only what is useful. No duplicate facts, no filler sections, no empty space inside cards, no element without
  a job. When unsure, delete it. Fewer words: cut lines, merge sections, never repeat a description.
- Information in layers: the default view answers "is it fine and what changed" for a non-technical reader;
  detail is one click deeper (a sheet for simple detail, a page for complex detail); the rest an agent can answer.
- Same container, spacing and component set on every page of an app. The same fact shows the same value on every
  surface (website, app, store listing, emails).
- Apps and dashboards: sidebar navigation (switcher on top, items below), user menu holds account and admin; admin
  has its own route and sidebar. Dashboards use charts with time ranges, a distinct colour per entity, a `live`
  badge only on real-time data, red only for a real failure with its reason. Alerts and badges must match reality.
- Never block the UI: only the control the user touched shows a pending state; optimistic updates; a progress bar
  on navigation; skeletons and complete loading, empty and error states; refetch on focus where data goes stale.
- Errors and labels in the user's words, never developer jargon; developer-only settings stay hidden.

## 3. Components

- One primary action per view, the rest secondary. Platform buttons carry the platform's icon (store, OS, chat
  app). External links open in a new tab; links to sibling products carry a referral parameter.
- Every interactive element has hover, `focus-visible`, disabled, loading and error states. Semantic elements
  before ARIA; icon-only buttons get a label; dialogs and sheets have a title.
- Forms: bound labels, the right input type and autocomplete, never block paste, inline errors with focus on the
  first one.
- Theme follows the device by default; a small system/light/dark switch (in the footer on websites, in settings in
  apps). Contrast at least 4.5:1 for body text, 3:1 for large text; logos must stay visible on both themes.
- Icons accurate for their meaning and from one set. Logos and icons: generate a few options and let the user pick.
- Motion: one authored moment per page at most, `transform`/`opacity` only, ease-out, under ~300 ms for UI, never on
  frequent or keyboard actions; honour reduced motion. Consumer apps may be playful (mascot, sound, smooth
  animation) when the brief asks for it.
- Avoid generated-page tells: eyebrow labels above headings, identical icon-title-text card grids, nested cards,
  gradient text, decorative glass, invented testimonials, logos or metrics.

## 4. Marketing pages

- Hero: one sentence on what it does for the user (benefits and pain points, not the technology or vendor names),
  at most two buttons, and the real product working: a demo video or interactive demo, autoplay, with sound or
  music, lazy-loaded at full quality (never shrink it to save bytes). Show a chat UI, not a terminal, when the
  product is driven by an agent. Mobile-app sites: the two store buttons and nothing else in the hero.
- Each feature section shows its own short demo; dead time cut, real content kept long enough to follow; only
  features the product really has. A demo or screenshot tool from `STACK.md` (Operations) can record them.
- Pricing cards on the landing page match the pricing page and each has a button; nothing overflows on a phone.
- Copy written natively for each audience and language, never machine-translated; re-read the whole page for odd
  line breaks. SEO is part of done for every public page (titles, meta, structured data, sitemap, internal links); each
  page starts from keyword research on real data (one main keyword), and the sitemap is submitted to the search
  consoles, which are checked for errors.
- Legal pages (privacy, terms) linked in the footer of every product site.

## 5. Native apps

- Mobile: respect safe areas (nothing under the navigation bar or home indicator); onboarding asks something useful;
  a notification tap deep-links to its own screen with actions; a setting per notification type; direct
  manipulation (tap the avatar to change it); share-sheet entry where users capture things; sign-in on the device.
- Desktop: few top-level sections; model the app on a familiar app type; preview of what the user is about to
  publish; update, feedback and settings always reachable (also from the sign-in screen); one Dock/menu-bar icon;
  auto-update works; try it on every OS you ship.
- Store screenshots come from the real app with owned demo data, one idea per frame, captions in the store's
  language, no prices, ratings or competitor names.

## 6. Email

- Built from a template: logo on top, one highlighted call to action, human tone, both themes legible, plain-text
  part. Transactional only (`STACK.md`, Email).

## 7. Done means seen

1. Seed realistic data, then look at every changed screen. For web, check phone, tablet and desktop widths,
   light and dark, Safari and a Chromium browser (back navigation and media included). Check each affected
   mobile platform and each desktop OS you ship. No horizontal scroll anywhere.
2. Look at the screenshots yourself; fix what they show before saying done.
3. Send the reviewer a preview link or screenshots/video before production. Address every piece of feedback in a
   round, not the first one or two.
4. For routine mobile E2E, capture the changed screens on the representative configuration from
   `kit/core/docs/standards/testing.md` rule 10. Use previews for other appearances or sizes without running
   the flow again; broader device checks belong in `extended`. For desktop, still snapshot light and dark.

## Optional third-party skills

Useful next to this one (read each project's README for the current install method; review any hook or telemetry
before an unattended run):
- **impeccable** (github.com/pbakaus/impeccable): design critique, audit, polish and native references.
- **shadcn** (official skill in github.com/shadcn-ui/ui): composing and updating shadcn components.
- **Marketing skills** (github.com/coreyhaines31/marketingskills): install only seo-audit, ai-seo, schema,
  site-architecture, copywriting and aso.
- **SwiftUI**: Apple's agent skills bundled with Xcode (export them; do not copy them into the repo).
- **Compose**: Google's official Android skills (github.com/android/skills): edge-to-edge, adaptive, performance.

One taste skill is enough: do not stack several design skills, SEO suites or per-framework duplicates.
