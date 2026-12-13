# Storage rules

Storage rules (`standards/storage.md`): the `store-unused` finding is asserted in the end-to-end test on a fixture; `index-missing` is a heuristic over `eq()` in `where` clauses of Drizzle SQLite packages (not joins, sorts, D1
bindings in other shapes); nothing measures rows read.
