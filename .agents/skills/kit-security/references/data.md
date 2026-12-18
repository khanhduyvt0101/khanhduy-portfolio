# Data map, retention, encryption and deletion (app-security rows 27-29, 43)

## docs/data.md
One table, one row per store (database table group, bucket, cache, queue, processor):

| Store | Class | Retention | Deletion path |
|---|---|---|---|
| `user`, `session` (D1) | personal | while the account exists | `deleteUser` |

Classes: `public`, `internal`, `personal` (anything tied to a person, an email counts), `sensitive` (payment
details, health, secrets, private messages). A `sensitive` row raises the tier floor to T2.

## Encryption (row 28)
- TLS in transit and the provider's encryption at rest cover ordinary rows.
- A third-party credential the app must use again (OAuth refresh token, a customer's API key) is sealed with
  `seal`/`open` from `kit/core/security` (AES-256-GCM, key from HKDF over the app secret with a purpose string, key
  version in the record, the row id bound as associated data): a copied ciphertext does not open under another row.
- Rotating the key: add the new version, re-seal on read or in one job, drop the old version after the job.

## deleteUser(id)
- Deletes sessions, rows, objects, caches, exports and processor copies (call the processor's delete API).
- Keeps justified financial and audit records (ids only).
- Writes one deletion-log line (user id, time) to a store outside the backed-up database; a restore drill re-applies
  the log so a deleted user stays deleted.
- Support-initiated deletion needs a verified identity (signed-in request or a reply from the account's address).

## Store privacy labels
Privacy labels, Data safety and permission texts come from `docs/data.md`: over-declare, never under-declare.
