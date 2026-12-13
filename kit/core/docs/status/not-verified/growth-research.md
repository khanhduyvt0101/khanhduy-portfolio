# Growth job market research

The `research` briefing section and its spend-guard path are tested against a stand-in cashbook and a stand-in
provider command (`core/cli/context-research.test.ts`); the prompt is checked by `core/autopilot/growth.test.ts`. No
real `growth` run has produced a `docs/market.md` yet, no real data vendor has been called through a provider, and
the agent host's web search inside an autopilot job (a widened `toolsets`) has not run.
