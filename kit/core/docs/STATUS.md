# Status

What ran and what did not. The historical entries record their original evidence and limitations.

- [Verified by a real run](status/verified/)
- [Not verified](status/not-verified/)
- [Known gaps](status/known-gaps/)
- [Open gaps found by adoption simulations](status/adoption-gaps/)

Add one Markdown file per item in the relevant directory, with a descriptive, unique filename and a title.
State what ran, where, and what remains unverified. Update the existing file when evidence changes; do not
append to this index. This lets independent branches add status entries without editing a shared file.

Optional front matter, before the title: `scope: fleet` marks an entry that only describes the kit authors' own
running systems (their production services, their hosts); the default, `scope: product`, is evidence or a limit
that holds for any repo built from the kit. A copy of the kit distributed to others can leave out `fleet` entries.
The front matter holds that one key and nothing else (`bun test ./test/status-scope.test.ts`).
