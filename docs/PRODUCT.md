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
- List only products Khanh Duy owns (owner rule, 2026-12-13): his Mac, iPhone and web apps get the cards and the 3D scene. Products he works on for others (ChatAcademia, PDF Vector, Orchestero) get one plain line of links ("I also work on ..."), no cards, logos or scene objects.
- Built on the AutopilotKit web pack: React Router SSR on Cloudflare Workers, React, Tailwind CSS v4, Radix-based shadcn, Bun, Biome, and Vitest (moved from Next.js without redesign; `.kit/customizations.md`).
- Do not invent customers, outcomes, testimonials, metrics, or commercial claims.

## Brand Commitments

- Preserve the name Khanh Duy, the signature mark, portrait, existing product logos, and the direct first-person voice.
- The landing page is a 3D desk at night (Three.js, Kenney CC0 models): scrolling tours the room, and the Mac screen, iPhone and cork board show his own products. All copy stays in server-rendered HTML so it is crawlable and readable without WebGL or JavaScript.
- Devices without a GPU get a still of the room instead of the live scene; reduced motion is respected.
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
