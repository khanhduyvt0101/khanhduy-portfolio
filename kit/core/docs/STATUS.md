# What ran and what did not

This version's limits are in one page of the kit folder you downloaded: `guide/KNOWN-LIMITS.md`. It names what is not
built, what is by design, and what has been tested with stand-ins but not run for real yet.

What the kit's authors run before each release: the kit's own checks, a new web product made from this version with
its full gate, an update of a product from an older version, and the attack tests in `test/redteam/`.

In your product, the proof is your own: `bun run kit gate full` and `bun run kit doctor` say what passed on your
machine. Run a pack's release path once with your own accounts before you rely on it.
