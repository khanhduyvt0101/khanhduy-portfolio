# Standard: cryptography and post-quantum (crypto inventory)

Applies to every host, service and product built with the kit. It is the kit's crypto bill of materials (CBOM): every
place the kit or its host encrypts, signs or hashes, which algorithm it uses, whether that is post-quantum (PQ), and
how a buyer verifies it on their own machine. Two threats differ and are handled in that order:

- **Harvest now, decrypt later (HNDL):** traffic recorded today, or a backup copy stolen today, is opened once a
  large quantum computer exists. Only key exchange and encryption matter here, and the fix is needed NOW.
- **Forgery:** a signature (host key, certificate, release signature) forged by a quantum computer at the time of the
  attack. A recorded signature reveals no secret; long-lived trust anchors (release keys, CAs) must move before such
  a computer exists, and the rest moves when the ecosystem has PQ certificates.

"Hybrid" below = a NIST post-quantum KEM (ML-KEM-768, FIPS 203) or sntrup761 combined with X25519: the session key
stays secret while either part holds (the protocols' standard combiners), so dropping in hybrid costs no classical
security. Symmetric ciphers with
256-bit keys (AES-256-GCM, ChaCha20-Poly1305) and SHA-256 or larger are quantum-adequate and stay.

## Inventory

| Boundary | Kit default | PQ | HNDL exposure left | Verify |
|---|---|---|---|---|
| SSH server (host-security drop-in) | only hybrid KEX the OpenSSH has (`mlkem768x25519-sha256` >= 9.9, `sntrup761x25519-sha512@openssh.com` >= 9.0) + curve25519 fallback; `ssh.pqOnly` drops the fallback | hybrid | clients without a hybrid KEX (some Go, paramiko, phone apps) fall back to curve25519 unless `pqOnly` | `install.sh pq-check`, `ssh -vv host 2>&1 \| grep 'kex: algorithm'` |
| SSH client | OpenSSH >= 9.0 prefers a hybrid KEX by default; macOS ssh lists `ecdh-sha2-nistp256` first, so a server that offers it (Go servers do) gets a classical session | hybrid if the server has one | set `KexAlgorithms ^mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com` in the client's `~/.ssh/config` on macOS | `ssh -G host \| grep kexalgorithms` |
| Forge git over SSH (`host/templates/platform/infra/forgejo`) | `SSH_SERVER_KEY_EXCHANGES = mlkem768x25519-sha256, curve25519-sha256` (no NIST curve, no DH group) | hybrid for OpenSSH >= 9.9 clients | OpenSSH 9.0-9.8 clients get curve25519 (Go's SSH server has no sntrup761): use the private network (below) | `ssh -vv -p 2222 git@forge 2>&1 \| grep kex` |
| TLS servers | Caddy >= 2.10 / Go >= 1.24 (build queue, `services/buildq`) and OpenSSL >= 3.5 offer `X25519MLKEM768` by default; kit services listen on loopback/private addresses behind them | hybrid | browsers and clients that do not offer the group | `pq-check` (the probe offers ONLY X25519MLKEM768: a completed handshake shows the server supports it on that route) |
| Edge (Cloudflare) + tunnel | browser->edge and cloudflared->edge prefer `X25519MLKEM768` | hybrid | old browsers | `curl https://<host>/cdn-cgi/trace` from a PQ client shows `kex=X25519MLKEM768` |
| TLS clients | Bun (BoringSSL) fetch and Node >= 22 with OpenSSL 3.5 offer X25519MLKEM768; curl, git-over-https, apt and the system Python use the distro OpenSSL (Ubuntu 24.04 = 3.0: classical only) | Bun/Node hybrid; distro tools classical until OpenSSL >= 3.5 | API tokens sent by distro tools to vendors; vendors that serve no PQ group (some payment and git hosts) stay classical whatever the client | `pq-check` item `clients.tls` |
| Private network | Tailscale >= 1.106 adds ML-KEM-768 to the WireGuard handshake when both peers are >= 1.106 (`tailscale status --verbose` shows `hybrid-pq`) | hybrid peer-to-peer | coordination-server traffic and Tailscale SSH are the vendor's and still classical; peers older than 1.106 | `pq-check` items `tailscale.pq`, `tailscale.peers` |
| Backups and secrets leaving the host | `age` >= 1.3 to `age-keygen -pq` recipients (`mlkem768x25519`); the pinned age (`host/gates/src/security/tools.json`) works on distros that ship an older one. age refuses to mix PQ and classical recipients: one classical recipient would open the file classically | hybrid when every recipient is PQ | copies already written to X25519 recipients stay openable (retention only deletes our copies, not stolen ones): rotate the long-lived secrets they hold | `pq-check` item `backup.pq.<glob>`; `pq: true` on the backup makes a regression fail `--check` |
| Secrets at rest on the host | root-only env files (`standards/secrets.md`) | not network-exposed | disk theft (use provider disk encryption) | `--check` secret hashes |
| App tokens and sessions | HMAC-SHA256 (support chat, outbox, spend guard, cashbook), AES-256-GCM + HKDF (web licence store), SHA-256 ids | symmetric: adequate | none | code: `rg -n 'HMAC\|AES-GCM'` |
| Vendor tokens | ES256/RS256 JWTs the vendor dictates (Apple, Google, Cloudflare Access) | classical signatures (forgery threat only) | none for HNDL | vendor's move |
| Host keys, user keys, certificates | Ed25519 / ECDSA, WebPKI certificates | classical signatures | none for HNDL; no public PQ certificates exist yet | - |
| Git objects | SHA-1 object ids with collision detection | classical hash | integrity, not secrecy | `git rev-parse --show-object-format` |
| Kit releases | a kit that pins release keys (`host/cli/src/release-keys.json`, set by a seller's edition build) accepts an update or `--kit` source only with `release.sig.json` signed by BOTH Ed25519 and ML-DSA-65 (FIPS 204) of one pinned key, over a SHA-256 digest of every file; the source kit pins none (its products fetch git tags over the transports above) | hybrid signatures (forgery needs both broken) | none for HNDL | `kit release keys` (fingerprints to compare with the seller's), `kit release verify <unpacked folder>` |

## Rules

1. Key exchange on every boundary the host controls MUST be hybrid PQ where the software has it, and MUST be proven by
   a real handshake, not a version guess. Check: `services/host-security/deploy/install.sh pq-check` exits 0.
2. A PQ regression the host can fix (sshd's first KEX, a served TLS endpoint without the group, Tailscale older than
   1.106, pinned age missing, a `pq: true` backup with a classical recipient) fails `--check`, so the daily `security`
   job reports it. Exposure the host cannot fix by a setting (distro TLS library, vendors, idle peers, backups not yet
   switched) is `info` and never fails. Check: `install.sh --check --json` lists no `ok: false` PQ item (exit 0 means
   no enforced failure among the checks that ran; an unanswered probe is reported as unknown).
3. Backups and secret exports that leave the host MUST be encrypted with age >= 1.3 to PQ recipients only, then
   marked `pq: true`. Restores and drills use the same pinned age (an older age cannot read PQ files). A backup job
   that encrypts before the ship command pipes through the store's own seal step (same pinned age and recipients as
   the store, so the restore test opens it on the host), never a bare `age` from PATH: the distro's age silently
   stays classical or fails the night the recipient turns PQ. Every such backup is listed in the host-security
   `backups` config with `pq: true` and a `maxAgeH`, so a failed night fails `--check`. Check: `pq-check` shows
   `hybrid post-quantum recipients` for every backup. Exception: restic repositories (AES-256, their password in
   the sealed store and the vault) are quantum-adequate under the symmetric rule above; the backup check lists them
   as `kind: restic` with freshness and restore-drill proof, never `pq: true`. age-pq stays for exports to public-key
   recipients and for secret exports.
4. Never build OpenSSH or OpenSSL from source on a production host to get PQ sooner: the host loses the distro's
   security updates. The next distro release brings it (Ubuntu 26.04: OpenSSH 10.2 with ML-KEM default, OpenSSL 3.5).
5. A kit that pins release keys MUST use a tree as an update or install source only after `verifyTree`
   (`host/cli/src/release-sign.ts`) accepted it with the keys of the CLI that runs (never the tree's own), before
   any of its code runs, on every load (a cached checkout too). This holds for a product's vendored CLI (what `kit
   update` runs); a kit checkout's own CLI runs its own tree and its unsigned test kits, so it checks on `kit release
   verify` only. Nothing in the environment or the project turns it
   off; the only switch is the pinned file (a lost signing key = the owner edits it). A first download has no
   installed key to check against: compare `kit release keys` of the unpacked folder with the seller's published
   fingerprints. A release that changes the key list is signed by a key of the old list that stays in the new one.
   Check: `host/cli/release-sign.test.ts`.
6. Claims about this MUST match the inventory: say "hybrid post-quantum key exchange (ML-KEM-768 + X25519)" for what
   `pq-check` proves, name what stays classical (certificates, host keys, signatures, distro tools, vendors), and never
   say "quantum-proof" or unqualified "quantum-safe".

## Cost

Measured once on a loaded 16-core host (Bun 1.4 client, two batches of 40 handshakes per group against Caddy 2.11 and a Go 1.27 server;
OpenSSH 9.6 client and server, 15 connections each): TLS handshakes with X25519MLKEM768 vs X25519 are within noise (batch medians 2-9 ms
either way, about 1.1 KB more per handshake); age with a PQ recipient encrypts 50 MB in about the same time as with
X25519 (the KEM runs once per file). sntrup761 connections took about 150 ms longer than curve25519 ones end to end on OpenSSH
9.6 (not isolated further; ML-KEM-768 is a much cheaper primitive).
