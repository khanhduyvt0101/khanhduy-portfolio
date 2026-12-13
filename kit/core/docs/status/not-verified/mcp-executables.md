# MCP executables

the macOS x64 executable was never run; none is signed (Windows SmartScreen/macOS Gatekeeper not tried);
no `.mcpb` was packed and nothing was published to the MCP registry. The web pack's MCP licence routes never
talked to real Polar (sandbox or live): checkout creation was answered by a loopback fake and the paid webhook was
signed locally; `subscription.revoked` (-> canceled) has no test. A release build (`--release`) was compiled but not run.
