---
name: kit-ai
description: Use when calling an AI model from product code.
---

# kit-ai

Use when product code calls a language, vision or speech model, adds a fallback model, or changes prompts. Rules:
`kit/core/docs/standards/appcore.md` (AI); cost recording: cashbook README.

## 1. Call shape

- Through `core/ai` (`runGuarded`, or `decideAttempt` for streams; README there) with a purpose alias from the
  product's `models.ts` (`defineModels`)
  (`summarize -> <model>`), never a model id at the call site. Default provider: the company's cloud model API;
  another provider only when it lacks the capability or a contract requires it.
- Native apps never hold model keys: they call the product's backend.

## 2. Guard and cost

The guard client is `spendGuard({ productId, env, waitUntil })` from `core/ai`: never a product copy of it.

1. The cost guard (cashbook) decides BEFORE EVERY billable attempt, including each retry and each fallback model.
   A denied attempt takes the product's degrade path (smaller model, cached answer, clear message).
2. Report the actual cost of every attempt, billed failures included, with product, feature and model.
3. Never meter one call through two wrappers (an existing product wrapper plus `core/ai`): pick one.
4. Roll a guard out by verifying its configuration first (budget present, project id right); only then fail
   closed. Keep the tested degrade paths.
5. Credits sold to users: reserve -> settle around the call (skill `kit-billing` section 5).

6. The release proves the key: `@kit/ai/credential-check` behind `/healthz?credentials=1`, the rollout's `credentials`
   pointed at it (`core/ai` README; `deploy.md` rule 22). A new model, project or key is covered by the same list.

## 3. Prompts

Prompts live in source next to the feature. Log `promptId` and a content hash per call, never the prompt text or
the user's input. A prompt many runs depend on gets a review before it ships.

## 4. Tests

A fake model in every test (fixed outputs, recorded fixtures); never a real model call in a test or gate.
`@kit/ai/testing`: `fakeGuard()` (records decisions and reports) and `fakeModel()`.

## Not built

An LLM gateway, a prompt registry, real-model tests.
