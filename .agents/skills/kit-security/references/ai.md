# AI inside products (app-security rows 15, 41; T2 4-5)

- Rule of two: in one run, allow at most two of (a) untrusted input (user text, retrieved pages, tool results),
  (b) private data or secrets, (c) state-changing or outbound tools. Count across later calls of the same run.
- Bind identity, tenant, budget and the allowed tool list outside the model; the model never chooses whose data.
- Each tool call is authorized as the calling user by the same code paths the UI uses.
- Render output escaped; no auto-loaded remote images or links; strip bot mentions.
- Spend: reserve the estimated cost atomically before the call (DB counter or Cashbook with `failMode: "closed"`
  on that path), reconcile after. The default Cashbook guard is a signal, not a cap.
- Tests (T2): a stub model that always tries the forbidden call (another user's row, an unlisted tool, a URL with
  data in the query). Assert the server refuses. 3-5 tests, under a second.
- MCP: tool descriptions are static; third-party tool results are untrusted input; a remote server checks the token
  audience is itself and never forwards tokens upstream.
