# Storage

Where data lives follows where the code runs. A store is created when code needs it, never in advance.

1. **Database.** Code on the edge host (a Worker) uses the host's SQL database, one per environment. Code on a
   server (bot, service, the kit's own services) uses SQLite on the server's disk.
2. **Files.** Object storage is for three things only: files a user uploaded, files users download (installers,
   exports) and backups. Caches, temporary files and build output never go there: use the server's disk, or
   nothing. A server product keeps user files on its disk and backs them up to object storage.
3. **Backups are off the machine.** A database or file directory on a server disk has a scheduled backup to object
   storage, written as few large objects (a continuous replica that writes many small objects is billed per
   write: lengthen its interval).
   Keep only hot data on the serving machine: backups and rarely read files go to cheap object storage, and
   one or two rollback versions are kept, not every release.
4. **No store in advance.** The templates bind a database for packs that need one and no bucket. Add a bucket in
   the change that adds the first file feature. `preview` gets its own database always
   (`environments.md`), and its own bucket only once production has one.
5. **One store per purpose per product.** Feedback attachments live in the feedback service, telemetry in watch,
   money in cashbook: a product does not create its own table or bucket for them (`data-ownership.md`).
6. **Indexes.** Every column a query filters, joins or sorts on in a table that grows has an index, added in the
   migration that adds the query. The host bills rows read, not queries: after a release, compare rows read per
   query in the host's database metrics; hundreds of rows read per query on a small table means a missing index.

Check: `kit doctor` finding `store-unused` (a store bound in the hosting config that no source file names) and
`env-store-shared` (a non-production environment bound to a production store); `index-missing` (a Drizzle SQLite
column filtered with `eq()` in a `where` that no index, unique constraint or primary key starts with; a heuristic).

## Buckets

1. **Provider.** Cloudflare R2 only where it is truly better: a bucket a Worker reads or writes through a binding,
   files the public downloads through a domain of ours (installers, update feeds, media), and media a social
   platform fetches. Everything else (backups, database replicas, files only a server touches, archives) goes to
   the company's S3 storage with a flat price and free requests (`company.objectStore`; the fleet uses Hetzner
   Object Storage). A continuous replica on R2 pays per write; on a flat-price store it costs nothing.
2. **Name** `<owner>-<product>-<purpose>[-preview|-staging]`, lowercase, no location and no environment unless that
   bucket exists for preview/staging. `purpose` is one word: `downloads`, `media`, `feedback`, `data` (one bucket
   per product split by prefix), `backups`, `vault` (locked), `litestream`. Bucket names are global and cannot be
   renamed: an existing bucket keeps its name. Move it only when nothing outside a release hard-codes its URL (a
   Worker binding switches in a release; a URL shipped in an installer, update feed or posted media keeps working:
   keep the old bucket or redirect its domain).
3. **One product, one bucket per provider and trust group**, split by fixed prefixes. A second bucket only for a
   different lock (Object Lock) or a different writer trust group:

   | Prefix | Holds | Lifecycle |
   |---|---|---|
   | `releases/` | immutable public files; the only public-read prefix | none (keep 1-2 rollback versions, prune by the release tool) |
   | `<app-data>/` (`media/`, `workspaces/`, ...) | the app's own files | none, or the app's retention |
   | `temporary-uploads/` | uploads waiting to be processed | expire 7 d |
   | `_backups/<tool>/<source>/` | backups and replicas | the tool rotates them; **never** an expire-all rule |
   | `_archive/del-<yyyy-mm-dd>/` | dead data waiting for deletion | deleted by hand on that date |

   Every bucket aborts unfinished multipart uploads after 7 days. An expiration rule on an empty prefix is allowed
   only on a bucket that holds nothing durable (social-media staging, short-lived relays) and says so in the
   registry (`"durable": []`). A locked bucket (Object Lock COMPLIANCE) also expires noncurrent versions after the
   retention and removes expired delete markers.
4. **Domains.** A public bucket serves through a custom domain per purpose (`dl.<product>`, `media.<product>`); the
   provider's default public URL (`*.r2.dev`) is not given out.
5. **Keys.** One key per writer (service or host), named after the writer so it can be revoked alone, limited to the
   buckets that writer needs. R2: a token with Bucket Item Read/Write on those buckets; no account-wide R2 write on
   a host (it can lift bucket locks). Providers whose keys are project-wide (Hetzner): one project per trust group,
   or a bucket policy that denies every other key. The off-site copy of backups never shares provider and account
   with the production data it protects, and its key lives only on the machine that writes it.
6. **Registry.** Every bucket of every provider is listed in the site's bucket registry (`buckets.json`: provider,
   location, owner, product, purpose, public, domains, keys, durable prefixes, lifecycle, lock). Host tools resolve
   buckets through it (`obj`, host-tools), so moving a bucket between providers is a registry edit.

Check: `obj check` (host-tools; the installer's `--check` runs it): `unlisted` bucket at a provider, `missing` bucket,
`delete-all` lifecycle on a durable prefix, `lifecycle-drift` against the registry, `key-overreach` (a key that can
list a bucket the registry does not give it), `name` (a non-standard name without a written `nameException`),
`lifecycle-unset` (an entry without its `lifecycle` list); `unchecked` lines name what could not be read. It runs daily
(`obj-check.timer`). R2's inventory is read with a read-only Cloudflare API token as the provider's `lister`.

