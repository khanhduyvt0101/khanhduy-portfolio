---
name: kit-mcp
description: Use when a product ships an MCP server for AI agents.
---

# kit-mcp

Use when a product gets an MCP server, adds an MCP tool, or releases its MCP executables. The core tools
(status, license_status, buy_license, send_feedback, get_agent_guide) come from `kit/core/mcp`; read its
`README.md` (tools, errors, install identity, product API contract), not its source. Never re-implement those
tools in the product.

## 1. Add the server (once)
1. `bun run kit add platform mcp --json`, then `bun install`. It creates `packages/mcp` and adds module `mcp`.
   Check: `bun run kit gate fast --json` is ok.
2. Fill the `mcp` block of `packages/mcp/package.json` (title, description, website, API URL, registry name,
   download base). It is the only copy of that metadata: the manifests are generated from it.
3. Product API: the web pack already implements the two install-authenticated routes of the contract
   (`packages/server/lib/mcp-install.ts`, table `mcp_install`, activated by the paid webhook); another backend
   implements them per `kit/core/mcp/README.md` "Product API contract" (one table, install id in the checkout
   metadata, paid/refunded webhook updates the row, one migration in its own change). Check:
   `bun run --cwd packages/mcp smoke --source` and the `status` tool against the preview API show
   `api.reachable: true` and the licence summary.
4. Feedback: the product needs an app in the feedback service that accepts install senders (platform `mcp`).

## 2. Add a product tool
1. `defineTool({ name, description, input, run })` in `packages/mcp/src/main.ts` (or a file it imports). Keep
   `run` a thin call to the product API or local code; throw `McpToolError(code, message)` with a code from the
   README table, never a new meaning for an existing code.
2. Describe the tool's workflow in `packages/mcp/agent-guide.md`: agents read it through `get_agent_guide`.
3. A test only for an essential flow, money or a bug that came back (skill `kit-testing`), with
   `connectInProcess` from `@kit/mcp/testing`. Check: `bun run kit gate full --json`.

## 3. Release
1. On the build machine, with the production feedback service URL in `FEEDBACK_URL` (and the watch ingest key
   and host if tool-call events are wanted): `bun run --cwd packages/mcp release:build`. It cross-compiles
   macOS arm64/x64, Windows x64, Linux x64/arm64 with `APP_ENV=production` baked in. Never bake production into
   a dev build.
2. `bun run --cwd packages/mcp manifests`: `dist/server.json` and `dist/<target>/manifest.json`.
3. Human items (ask once, then stop until done):
   - Sign each executable (and notarize on macOS) with the company's certificates. Follow each OS vendor's
     current docs. Unsigned executables are blocked or warned about by the OS.
   - Pack each `dist/<target>/` into a bundle with the bundle tool, put its sha256 into `server.json`, host the
     bundles at the download base, and publish `server.json` to the MCP registry after the namespace is
     verified for the company domain. Follow the bundle tool's and the registry's current docs.
4. Check: the current-OS executable passes `bun run --cwd packages/mcp smoke`; agents on the other OSes are
   checked on a machine of that OS (not verified by the kit itself).

## 4. Remote connector (Claude, ChatGPT/Codex, MCP Registry)
A hosted MCP server is the `connector` pack (`bun run kit add platform connector --json`): streamable HTTP, OAuth
resource server (token audience = the server URL, checked by introspection; tokens never passed upstream), tools
with `title` + `readOnly`. Listing metadata lives once in `packages/connector/package.json` `connector`;
`bun run --cwd packages/connector package` writes `dist/server.json` + the plugin ZIP. Publish: channel `registry`
(Kit adapter `packs/channels/mcp-registry`, `--dry-run` first), `claude` and `openai` are manual portal steps
(`pack.json` checklists). Check: `bun run kit gate full --json` (smoke = real HTTP round trip).

## Rules
- This pack is stdio; the remote server is the `connector` pack and reuses the product's tools, not these files.
- Production only: dev runs read `APP_ENV`; outside production feedback is captured locally and telemetry is
  off (`kit/core/docs/standards/environments.md`). Buying from a non-production API uses the payment sandbox.
- Never ask the user for card data or secrets through a tool; checkout happens on the hosted page.
