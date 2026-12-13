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
