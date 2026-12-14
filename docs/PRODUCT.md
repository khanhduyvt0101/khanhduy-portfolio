# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Visitors evaluating Khanh Duy's work as an indie app owner and software developer, including potential users, collaborators, and professional peers.

## Product Purpose

Present Khanh Duy, the products he owns, and the products he helps build in one concise portfolio. Success means visitors can quickly understand the distinction between owned products and developer work, inspect each product, and reach the relevant live site or social profile.

## Positioning

The portfolio connects a real indie product portfolio with hands-on developer work across focused macOS, iOS, AI, and document products rather than presenting generic skills or invented case studies.

## Operating Context

Visitors primarily scan the home page, move between his Mac, iPhone and web apps, open product websites, and use the footer to reach Khanh Duy's verified profiles or email.

## Capabilities and Constraints

- Preserve the existing single-page information architecture, product descriptions, external URLs, structured data, metadata, light and dark themes, and responsive behavior.
- List only products Khanh Duy owns (owner rule, 2026-12-13): his Mac, iPhone and web apps get the houses and stamp cards, in his order KD-01..KD-07 (`lib/profile.ts`). Products he works on for others (ChatAcademia, PDF Vector, Orchestero) get one plain line of links ("I also work on ..."), no cards, logos or houses.
- Built on the AutopilotKit web pack: React Router SSR on Cloudflare Workers, React, Tailwind CSS v4, Radix-based shadcn, Bun, Biome, and Vitest (moved from Next.js without redesign; `.kit/customizations.md`).
- Do not invent customers, outcomes, testimonials, metrics, or commercial claims.

## Brand Commitments

- Preserve the name Khanh Duy, the signature mark, portrait, existing product logos, and the direct first-person voice.
- The landing page is "Hẻm KD" (owner-approved redesign, 2026-12-14): a photoreal miniature Saigon alley at night. Each lit house is one app; its sign is lit while the app is up; tapping it opens a perforated stamp with a spec sheet; every release leaves a postmark in the ship log; the footer is the back of an envelope with his KD signature. All copy stays in server-rendered HTML so it is crawlable and readable without JavaScript.
- Live values (per-app status and version) come only from the `status:v1` push; old or missing data is never shown as live or filled in.
- Owner rule: the site reveals no infrastructure. No text may say the apps, sites or servers run on a Mac mini or his own hardware, and no uptime, "last report" or feed timestamps are rendered. The 3D Mac mini is only a desk object ("Drop an app on the Mac mini" is the toy).
- Reduced motion gets a static street (no pan, no smooth scroll, signs already lit).
- Glass UI remains the visual system for the 404 and error pages.

## Evidence on Hand

- Portrait and signature assets under `public/`.
- Real product and platform assets under `assets/`.
- Product names, descriptions, domains, URLs, social profiles, and update date in `lib/profile.ts`.
- Existing metadata and structured-data implementation in `app/` and `lib/seo.ts`.

## Product Principles

- Let real products and their identities lead the experience.
- Make ownership and developer contribution immediately understandable.
- Prefer direct navigation and working destinations over decorative interaction.
- Preserve accessibility, responsiveness, and performance while making the visual system distinctive.
