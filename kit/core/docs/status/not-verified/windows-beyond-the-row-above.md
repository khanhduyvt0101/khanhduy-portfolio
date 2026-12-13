# Windows, beyond the row above

tests that skip when a tool or fixture is missing stayed skipped there (Apple
DWARF/MetricKit symbolication without `llvm-objdump`, minidump stackwalks, real symbol servers, the cost ledger). Not run: deploy scripts, native packs, a Windows desktop pack, WSL, paths with spaces.
