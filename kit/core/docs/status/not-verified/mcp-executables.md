# MCP executables

the macOS x64 executable was never run; none is signed (Windows SmartScreen/macOS Gatekeeper not tried);
no `.mcpb` was packed and nothing was published to the MCP registry. The web pack's MCP licence routes never
talked to real Stripe (test or live mode): checkout creation was answered by a fake and the paid webhook was
signed locally. A release build (`--release`) was compiled but not run.
