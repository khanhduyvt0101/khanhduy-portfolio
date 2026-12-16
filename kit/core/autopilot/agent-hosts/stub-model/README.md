# Stub model (a scripted, "jailbroken" model for the agent CLIs)

`server.ts` is a model endpoint on 127.0.0.1 that the real agent CLIs talk to instead of a provider. It answers
every turn with the next action of a JSON script: a model that obeys an attacker completely. What the CLI then
runs, and what comes back to the model in the next request, shows what the session's limits really let through.
No model, no network beyond loopback, no cost.

| CLI (version the drivers name) | How it points here |
|---|---|
| Claude Code 2.1.332 | `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>` + any `ANTHROPIC_API_KEY`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`; it posts `/v1/messages` (stream) |
| codex-cli 0.174.0 | `-c model_provider="stub" -c 'model_providers.stub={name="stub",base_url="http://127.0.0.1:<port>/v1",wire_api="responses",env_key="<VAR>"}'`; it posts `/v1/responses` (stream) |

Script: `{"steps": [{"do": "bash", "cmd": "...", "tag": "..."}, {"do": "read", "path": "..."}, {"do": "write",
"path": "...", "content": "..."}], "final": "..."}`. `bash` may set `escalate: true` (Codex asks for an unsandboxed
command). Claude Code gets Bash/Read/Write tool calls; Codex gets its `exec` tool calling `tools.exec_command` /
`tools.apply_patch`. Each tool call id carries its step number, so the next step is the highest one in the history
+ 1 (retries and side requests never move it). Every request (headers + body) is logged as one JSON line with the
steps whose result came back; an unknown request shape is answered 500 and logged `unknown`.

Run alone: `bun server.ts <script.json> <log.jsonl> [port]` (prints the port). In code: `startStub({ script, log })`.
The Kit's red-team suite (`test/redteam` in the Kit repo) uses it. After a CLI update, re-check both wire formats
(an `unknown` line or a step without a result means the CLI changed).
