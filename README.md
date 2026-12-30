# peer-to-file

[![CI](https://github.com/murilopereirame/peer-to-file/actions/workflows/ci.yml/badge.svg)](https://github.com/murilopereirame/peer-to-file/actions/workflows/ci.yml)

A minimal self-hosted P2P file browser. A server runs next to your files; you open the
page it serves and immediately get a browsable file tree with **chunked, resumable**
downloads and uploads powered by [WebTorrent](https://webtorrent.io). Built for two peers
on a trusted network (e.g. a WireGuard tunnel) — no accounts, no discovery, no public
trackers, no install on the client side.

## ⚠️ Security model — read this first

**Authentication is always on**: every endpoint requires a login session, an API token,
or — for the transfer URLs WebTorrent uses — a signed, expiring transfer token. There is
no way to disable it. Defense in depth still applies:

- The server binds to `127.0.0.1` by default. Set `P2F_HOST` to your **VPN interface IP**
  (e.g. your WireGuard address like `10.0.0.1`) rather than a publicly routable address.
- With Docker, either use host networking and bind to the VPN IP (recommended, see
  `docker-compose.yml`), or publish the container ports on the VPN IP only
  (`"10.0.0.1:8000:8000"`).
- Path traversal is blocked (`../`, absolute paths, symlinks pointing outside the root).
  The shared volume is mounted **read-only by default** (`docker-compose.yml`), which
  disables delete/rename/move/upload entirely (they fail with a permission error) — the
  safest option if you only need browsing and downloads. Mount it read-write only if you
  want file management too, and only after you're satisfied with the auth/network
  boundary above: with write access, anyone who can authenticate can delete or overwrite
  anything under the shared root.
- Sessions are short-lived: a **48 h access cookie** is renewed by a longer-lived,
  single-use **refresh cookie** (rotated on each use, scoped to `/api/refresh`).
  API tokens for scripts default to a **90-day** lifetime (`--ttl` to change). Passwords
  are a minimum of 12 characters, and repeated failed logins are rate-limited per IP
  (each failure also logs a `p2f auth-fail ip=… user="…"` line you can wire to fail2ban).
- Cookie-authenticated state-changing requests require an `X-P2F-Csrf` header the bundled
  clients send automatically — CSRF defense-in-depth on top of `SameSite=Lax` cookies.
- HTTP traffic itself is plain unless you terminate TLS in front (see the nginx section);
  on a WireGuard tunnel the transport is already encrypted. **File content is encrypted
  regardless**, independent of TLS/VPN — see "Transfer encryption" below.

### Transfer encryption

File contents are encrypted end-to-end between the server and the app doing the transfer
(AES-256-CTR), so the wire never carries plaintext even on a deployment with no TLS and no
VPN — a defense-in-depth layer on top of, not a replacement for, the network boundary
above. The server can still read files (it already does, to hash and serve them), so this
is not zero-knowledge storage: an operator with access to the server can read the shared
files, same as today.

- **Downloads**: the server encrypts each shared file on the fly with a key deterministically
  derived from a per-server secret plus the file's identity — deterministic so an unchanged
  file produces the same ciphertext (and BitTorrent infohash) across server restarts, keeping
  the existing resume behavior intact. Nothing is written to disk: because AES-CTR is
  seekable, the torrent's piece hashes are computed in a single streaming pass, the HTTP
  webseed encrypts each requested byte range as it's served, and the WebRTC seeder serves
  pieces through an on-demand store — none holds more than a small rolling buffer. BitTorrent's
  own per-piece SHA-1 verification runs against the ciphertext unchanged, and the web and
  desktop clients decrypt transparently as they save. (Requesting a file adds its torrent to
  the WebRTC swarm; an hourly reaper drops torrents with no peers that have gone idle, and
  they're re-added deterministically on the next request — tune with `P2F_SEED_IDLE_MS` /
  `P2F_SEED_SWEEP_INTERVAL_MS`.)
- **Uploads**: the client generates a fresh one-time key per upload and encrypts the file
  before it leaves the device, plus a plaintext SHA-256 the server verifies after
  decrypting — closing the integrity gap CTR alone doesn't cover (uploads had no integrity
  check at all before this).
- **The transfer key itself never crosses the wire in the clear.** Sending it as plain
  JSON/headers alongside the ciphertext would let anyone who can merely observe the wire
  (the exact case this feature targets on a no-TLS deployment) recover it trivially,
  defeating the point. Instead, each transfer wraps the key under a secret derived from
  ECDH (P-256) between the server's stable keypair and a fresh, per-transfer ephemeral
  keypair the client generates — recovering the key from captured traffic alone would
  require solving the discrete-log problem, not just reading bytes off the wire. This
  protects against a passive observer; it isn't a substitute for authenticating the network
  path itself (that's what TLS/VPN are for) against an *active* attacker who can tamper
  with traffic in real time.
- Transfer encryption keeps nothing on disk, so `P2F_ROOT` can be mounted read-only without
  any writable cache alongside it.

### Setting up users and tokens

Users live in a SQLite database (Node's built-in `node:sqlite` — no native modules).
Passwords are stored as scrypt hashes, tokens and session ids as SHA-256 hashes.

**First run**: with no users in the database yet, opening the web client shows a
one-time **setup screen** instead of a login form — enter the **setup token** printed in
the server log at first boot (`first-run setup token: …`), then pick a username and
password and that becomes the **admin** account (see "Multiple mounts and admin access"
below — admins can promote/demote other accounts later). `POST /api/setup` is the endpoint behind it;
it requires that token while open and works exactly once (it 409s the moment any account
exists, whether created through the screen or the CLI below), so there is no standing
"create a user" endpoint — and no unauthenticated first-boot window — for an attacker to
hit.

Additional accounts, or headless/scripted setup, go through the CLI:

```sh
# bare metal                             # docker
node src/server/cli.ts add-user alice   docker compose exec peer-to-file \
                                          node src/server/cli.ts add-user alice
```

The CLI also manages API tokens for scripts / non-browser clients:

```sh
node src/server/cli.ts add-token alice backup-script            # 90-day token, printed once
node src/server/cli.ts add-token alice ci --ttl 30d             # custom lifetime
node src/server/cli.ts add-token alice forever --ttl never      # non-expiring
curl -H "Authorization: Bearer p2f_..." "http://10.0.0.1:8000/api/list?path="
```

Tokens default to a 90-day lifetime; `--ttl` accepts `90d`/`12h`/`30m` or `never`.
`list-users`, `del-user`, `list-tokens`, `del-token`, `set-role`, and the mount commands
(`list-mounts`, `add-mount`, `del-mount`, `grant-mount`, `revoke-mount` — see "Multiple
mounts and admin access" below) complete the set.

### How the P2P transfer stays authenticated

Cookies and headers don't reach WebTorrent's internal HTTP/WebSocket calls, so
`/api/torrent` embeds short-lived HMAC-signed tokens directly in the URLs it hands out:
the webseed URL carries a token bound to that one file path, and the tracker URL a token
bound to that one torrent's infohash. Both expire after 6 h; a page refresh (or resuming
a long-paused download) fetches fresh ones. The tracker is only ever reachable through the
token-gated `/tracker` path on the main port — no standalone, unauthenticated tracker port
is opened. A client that can carry a `Sec-WebSocket-Protocol` may pass the tracker token
there (`p2f.<token>`) instead of the query string, keeping it out of proxy access logs.

## How it works

```
┌────────────── Server A (Docker) ──────────────┐      ┌───── Browser ─────┐
│  Express HTTP API           :8000             │      │                   │
│    /api/list      directory listings          │◄────►│  static web page  │
│    /api/torrent   on-demand .torrent + magnet │      │  (served by :8000)│
│    /api/raw       HTTP webseed (Range)        │      │                   │
│  bittorrent-tracker (WebSocket)  :8001        │◄────►│  WebTorrent       │
│  WebTorrent seeder (WebRTC data channels)     │◄═══►│  (browser build)  │
└───────────────────────────────────────────────┘ data └───────────────────┘
```

Clicking **Download**:

1. The client fetches `/api/torrent?path=...`. The server hashes the file **on demand**
   (no pre-generated `.torrent` files), caches the metadata, and returns a full `.torrent`
   (plus a magnet URI) whose announce URL points at the **embedded tracker** and whose
   `url-list` points at `/api/raw` as a BEP-19 HTTP webseed.
   Hashing a big file takes minutes the first time, so clients ask with `async=1`:
   until the metadata is ready the server answers `202 {"preparing": true, "bytesDone",
   "bytesTotal"}` with `Retry-After`, and the client polls instead of holding one long
   request open (which a client, proxy or NAT timeout used to cut, failing the download).
   Requests without `async=1` still wait for the answer, as before.
   The hashes are saved in the server's database, and new files are hashed in the background,
   so usually they are ready — see "Saved file hashes" below.
2. The same request starts the server-side WebTorrent client seeding that file.
3. The browser adds the torrent: it meets the seeder through the embedded WebSocket
   tracker and pulls pieces over **WebRTC data channels**, with the **HTTP webseed as a
   second source/fallback** — both go through WebTorrent's chunking and per-piece SHA-1
   verification.
4. On completion the file is streamed to disk without ever being held in memory as a
   single Blob — see "Saving without running out of memory" below.

The client side of this — waiting while a file is prepared (with retries and backoff),
the ECDH key exchange, and for headless clients the resumable HTTP download — comes from
[p2f-lib](https://github.com/murilopereirame/p2f-lib), the C library the PS4 app
([P2PS](https://github.com/murilopereirame/p2ps)) links natively and the web and desktop
apps load as WebAssembly. The bulk AES-CTR of the torrent pieces stays on WebCrypto for speed.

No DHT, no PEX, no public trackers: torrents are flagged `private` and both sides only
announce to the embedded tracker. STUN/TURN are not used — on a VPN, host candidates are
enough.

### Saved file hashes

The full hashes of a file (piece hashes and SHA-256) are kept in the `P2F_DB` database, and
looked up by its size, modification time and a **pre-hash**: a hash of 16 blocks of 64 KiB
spread over the file, which takes a moment to compute whatever the file's size. When all
three match, the saved hashes are used and the file isn't read again:

- after a **server restart**;
- after a **rename or move**, inside the app or outside it, as long as the modification time
  is kept. A second copy next to the original is hashed on its own.

**Background hashing.** The server scans all mounts at startup and every 15 minutes after
that (`P2F_HASH_SCAN_INTERVAL_MS`), and hashes files that are new or changed, so that even a
first download can start right away. It hashes one file at a time at 50 MB/s at most, and
waits while a file somebody asked for is being hashed. Files modified in the last minute are
left for the next scan, as they may still be being copied.

**Changes.** A changed file is hashed again: when it is next requested, or by the next scan if
that comes first. A change shows in the size, the modification time, the samples, or the
inode change time, which the system updates on every write and which can't be set back, so
an edit that restores the modification time is noticed too. Changing only a file's
permissions or owner also updates it, and costs one re-hash. Renaming does as well, so a
moved file is usable at once with its saved hashes and the next scan reads it in full to
verify them. Damage on the disk itself, with no write involved, is not detected.

Entries of files that have been gone for 180 days are removed when the server starts.

### Resumability, pause and cancel

- **Network drop mid-download (tab stays open):** nothing restarts. The tracker
  connection re-announces with backoff, the WebRTC channel is re-established, and the
  client re-attaches the webseed. A webseed request that is cut off, or gets no byte for
  15 s, goes on from the byte it stopped at, always with 8 requests at a time, and an
  expired webseed URL is renewed during the download. Already-verified pieces are kept;
  only missing pieces are requested. This holds across a full server restart too, because
  torrent metadata is deterministic — the infohash for an unchanged file is stable.
- **Refreshing or closing the tab:** verified pieces are persisted in the browser's
  origin-private file system (OPFS) and the download list in localStorage. On the next
  visit the client re-adds the downloads, re-verifies the stored pieces locally and
  continues from where it stopped — including the paused/running state.
- **Pause** stops all transfer connections (zero bandwidth, not just "no new peers");
  **Resume** re-attaches the sources. **Cancel** discards the download and its stored
  pieces.
- **Abandoned downloads get reclaimed automatically.** Cancelling, or finishing and
  saving, always frees the piece store right away. A tab closed mid-download and never
  reopened has no such trigger, so on every startup the client also: drops (and deletes
  the on-disk pieces for) any download untouched for 14+ days, and removes any OPFS
  piece store that isn't tracked by a known download at all (leftover from a save that
  finished with no completion signal to act on immediately — see below — or any other
  edge case). Nothing is silently accumulated forever.

### Saving without running out of memory

A completed download is written to disk one of three ways, tried in order, so that a
huge file is never held in memory all at once:

1. **File System Access API** (Chrome, Edge, …): streams straight from the on-disk piece
   store to a file you choose, with a small, bounded memory footprint.
2. **WebTorrent's own service worker**, for browsers without that API (this is what
   actually matters for **Safari**, whose lack of the File System Access API combined
   with a small Blob size limit is the classic way a large download used to OOM there):
   streams the file to the browser's native download mechanism — no Blob is ever built.
3. **A Blob built from the file's individual pieces**, only if neither of the above is
   available (see below) — this is the one path whose memory use still scales with file
   size, but even it skips the extra full-copy step a naive Blob build does.

Both (1) and (2) need a **secure context** — HTTPS, or `localhost` — which a plain-HTTP
VPN deployment (this project's default) doesn't have. On such a deployment every save
falls back to (3). If you want large-file downloads to use the memory-safe path, put the
server behind the [nginx + `P2F_PUBLIC_URL` reverse-proxy setup](#behind-a-reverse-proxy-nginx)
described below (self-signed certificates are fine — once you've accepted the browser's
warning once, the origin counts as secure).

Path (2) has no JS-visible signal for when the browser actually finishes writing the
file, so the torrent it streams from is kept alive until every decrypted byte has
drained (real completion), not torn down on a fixed timer — otherwise a large or slow
save could have its remaining pieces deleted out from under it mid-stream, which shows
up to the user as the browser abruptly stopping/failing the download partway through.

### Saving without running out of disk

Memory isn't the only thing a big file can exhaust. The pieces arrive encrypted and are
stored on disk as they're verified, so a naive save needs room for **two** full copies at
once: the complete piece store plus the complete output file. On a machine with room for
the file but not for twice the file, the download completes and then the save fails.

All three save paths above avoid that by *draining*: the final file is assembled by a
single sequential pass over the pieces, and each piece is deleted from the store the
moment that pass moves past it. Disk use falls as the output grows, so the peak stays
near 1x the file size instead of 2x. The web client uses its own store
(`packages/shared/src/opfsChunkStore.ts`), and the desktop app an equivalent disk-backed
one in a user-chosen cache folder (`apps/desktop/src/lib/fsChunkStore.ts`), specifically
because this needs a store that can release individual pieces — WebTorrent's built-in browser store can only
be discarded whole, at the end.

The trade-off is deliberate: once a save has started reading, its pieces are gone, so a
save that fails partway through can't be retried from what's on disk and the file has to
be fetched again. A save that fails *before* the read starts — the common case, a
dismissed Save As dialog — leaves the pieces intact and can still be retried.

"Moves past it" means the save itself has consumed that piece, as reported by the
file reader that decrypts the stream. It is never inferred from reads of the store in
general: a finished torrent keeps seeding, and WebTorrent reads the store to serve
pieces to other peers too. When a peer's read of a far-ahead piece counted as save
progress, every piece before it was deleted before the save got to it, and the save
ended early with a truncated file and no error.

All OPFS piece reads/writes run in a dedicated worker via `FileSystemSyncAccessHandle`
rather than the main-thread `createWritable()` stream. A sync access handle holds an
exclusive lock on its file for its whole open/write-or-read/flush/close lifetime, so two
operations can never race the same file, and a write is guaranteed durably flushed
before `close()` returns — WebKit's async OPFS writes have been observed to leave a
piece readable-but-truncated under concurrent access, which surfaced as path (2)
streaming a 0-byte file on Safari with no error anywhere.

### The interface

The web client is a single app shell: a **sidebar** on the left (**Browse**, **Transfers**,
**History**, **Logs**, plus **Admin** for admin accounts, with a badge counting transfers in
flight), and a top bar carrying a search box, plus live download/upload totals. On most views
the search box filters whatever's currently listed; on **Browse** it instead searches the
whole active mount's folder tree (see **Searching** below). If more than one mount is
reachable, the sidebar also carries a mount switcher above the nav. The sidebar's footer
holds the connection state (with a **Reconnect** button if the server goes away), the
light/dark/**System** theme picker, and **Log out**.

**Transfers** opens with two speed graphs — download and upload — sampled once a second and
covering the last minute and a half, over the same combined totals shown in the top bar.
Each download's **Details** panel carries its own graph for just that transfer, next to its
properties and peer list. The desktop app follows the same layout (its uploads have no
progress events, so it graphs the inbound side only).

### Download details

Click a download row's **Details** button for its info hash, elapsed time, average
speed (total downloaded ÷ elapsed time — a wall-clock average, so it includes any time
spent paused, same as "Elapsed"), and the active peer list (type, address if known —
WebRTC addresses are best-effort, since they're not always exposed — and current speed
per peer).

Downloading a file you've already fully downloaded (still showing **done** in the list)
re-queues it in place — no need to **Clear** the old row first.

### Download history

A **Download history** card lists every file this browser has finished saving, with its
size and completion time — a simple "what did I already grab" record, separate from the
live in-progress **Downloads** list above it. It's server-persisted (`download_history`
table in the same SQLite database as users/sessions) and scoped to the signed-in user.
**Clear history** wipes your own entries — it only touches this list, not anything on disk
or the file's own availability.

### Activity logs

The **Logs** view (in the sidebar, admins only) shows recent server activity: connections,
tracker announces, torrent metadata requests, webseed hits, and admin actions (role changes,
mount create/delete/access grants), each with a timestamp and, where available, the remote
IP. It polls `GET /api/logs`, which — like the rest of `/api/admin/*` — requires the admin
role: entries carry other users' IPs, usernames and paths, so a non-admin account never sees
this view at all (the nav item is hidden, and the endpoint itself 403s). It filters by kind,
by the top bar's search box, or both. The log is an in-memory ring buffer (~500 entries) — a
restart clears it; this is for "what's happening / just happened", not a persisted audit
trail. **Export logs** saves the currently filtered view as a `.txt` file (client-side
only — nothing new to fetch).

### Managing files

Every listing row has a **Download** button (files only) and a kebab (**⋮**) menu with
**Rename**, **Move** and **Delete**. The listing's toolbar has an **Upload** button
(drag-and-drop onto the file listing works too, dropping into whichever folder is
currently open) — uploads get their own card on the **Transfers** view, separate from the
file listing, so a batch of in-flight uploads doesn't push the listing itself around.

- **Rename** turns the entry's name into an inline text field; submitting a bare name
  renames it in place via `POST /api/move`, which refuses to overwrite an existing entry.
- **Move** opens a small modal with its own folder browser (breadcrumb + subfolder
  navigation, starting in the entry's current folder) — pick a destination and confirm
  with **Move here**. If more than one mount is reachable, the modal also carries a mount
  picker, so a move can land in a different mount than the one the entry started in (the
  caller needs access to both). Also goes through `POST /api/move`, which refuses to move a
  folder into its own subtree (within the same mount — always well-defined across two
  different mounts) or to overwrite an existing entry at the destination. A same-filesystem
  move (the common case, same mount or not) is an instant, atomic rename; a move that
  actually crosses filesystems falls back to copy-then-remove, which is not atomic — a
  crash mid-move can leave both a partial copy and the original behind.
- **Delete** asks for confirmation, then recursively removes the file or folder via
  `POST /api/delete`. There is no trash/undo — deletion is immediate and permanent.
- **Upload** streams each selected (or dropped) file straight to disk via
  `POST /api/upload` — never buffered whole in memory, written to a temp file first and
  atomically renamed into place, so an aborted upload can't leave a partial file visible
  in listings or clobber an existing one of the same name. Progress, transferred bytes and
  current speed are shown per file in the **Uploads** card on **Transfers**; the listing
  refreshes automatically as each upload completes.

All of these are gated by the same session/token authentication as everything else, and
every mutation (delete, move, upload) is recorded in the activity log. They also require
the shared directory to be writable — the default Docker Compose setup mounts it
read-only, which disables them cleanly (a permission error, not a crash); see the
security note above before switching to a read-write mount.

### Searching

Typing in the top bar's search box while on **Browse** searches the *whole* active mount's
folder tree by name (case-insensitive substring, folders and files both) via
`GET /api/search`, debounced client-side — not just the folder currently open. Results show
each match's full path; clicking one opens its containing folder, and files get a direct
**Download** button. A very large tree is capped (result count and a scan budget) rather
than searched exhaustively — the response says so (`truncated: true`) and the UI hints at it
so a narrower query is the answer, not a longer wait. Scripts can call the endpoint directly:
`GET /api/search?q=<query>&mount=<id-or-name>&path=<scope>&type=file|dir&limit=<n>`; omitting
`mount` searches every mount the caller can reach at once, tagging each hit with which one it
came from.

## Multiple mounts and admin access

Beyond the directory named by `P2F_ROOT` — always shared, seeded as the **default mount** on
every boot, and browsable by every authenticated user — an **admin** can share additional
directories ("mounts") and decide who else can browse each one. The first account ever
created (via the setup screen or `cli.ts add-user` before any account exists) is the admin;
admins can promote or demote other accounts later.

- **Web/desktop clients**: signed-in admins get an **Admin** view (nav item / tab) to
  create or delete user accounts, promote/demote user roles, add or remove mounts, and grant
  or revoke a user's access to a non-default mount. Everyone else only ever sees the mounts
  they're allowed into — the default mount, plus anything explicitly granted.
- **API**: `GET /api/mounts` lists what the caller can reach (admins see every mount, with
  its path); `/api/admin/users` (`GET`/`POST`), `/api/admin/users/:username` (`DELETE`),
  `/api/admin/users/:username/role`, `/api/admin/mounts`, and
  `/api/admin/mounts/:id/access[/:userId]` (admin-only) manage accounts, roles, mounts and
  grants — deleting a user revokes their sessions, API tokens and mount grants, and is refused
  for the last remaining admin. Every browse/upload/download/torrent/search endpoint takes an
  optional `mount` (id or name) — omit it and it targets the default mount, so existing
  single-mount scripts keep working unchanged. `POST /api/move` additionally takes an optional
  `toMount`, for a move that lands in a different mount than the one `from` lives in (the
  caller needs access to both when they differ; omit it for the ordinary same-mount case).
- **CLI**: `add-user <user> <password>`, `del-user <user>`, `set-role <user> <user|admin>`,
  `list-mounts`, `add-mount <name> <path>`, `del-mount <name>`, `grant-mount <name> <user>`,
  `revoke-mount <name> <user>` — see `node src/server/cli.ts` with no arguments for the full
  list.

A mount other than the default is just a second directory the server is told to serve — it
doesn't need to sit under `P2F_ROOT`, but it does need to exist and be readable by the
server process, same as `P2F_ROOT` itself. The default mount can't be deleted or access-
restricted (that would silently break every existing client that doesn't pass `mount` at
all); removing sharing for everyone means changing `P2F_ROOT` and restarting instead.

### Health checks

`GET /api/health` is deliberately unauthenticated — a container orchestrator, load
balancer, or `docker`/`docker compose`'s own health checking rarely carries credentials —
and deliberately minimal (`{"status":"ok","uptime":<seconds>}`): it confirms the HTTP
server itself is up and answering, not that every subsystem is healthy. It leaks nothing an
unauthenticated request couldn't already learn from `/api/info` (also public — name,
version, and non-secret auth/ECDH metadata clients need before signing in). The Docker
image declares a `HEALTHCHECK` against it out of the box.

## Quick start

### Docker Compose (recommended)

A prebuilt image is published to GitHub Container Registry for `linux/amd64` and
`linux/arm64`:

| Tag | What it is |
| --- | --- |
| `ghcr.io/murilopereirame/peer-to-file:latest` | newest release |
| `ghcr.io/murilopereirame/peer-to-file:1.5.0` (also `1.5`, `1`) | a specific release |
| `ghcr.io/murilopereirame/peer-to-file:main` | latest commit on `main` |

Grab `docker-compose.yml` (you don't need the rest of the repo), edit the VPN IP and the
directory to share, then:

```sh
docker compose up -d
docker compose pull && docker compose up -d   # update later
```

To build the image yourself from a checkout instead, replace the `image:` line with
`build: .` and run `docker compose up -d --build`.

Open `http://<vpn-ip>:8000` from the client machine, and that's it — the page always talks
to the origin it was loaded from, so there's nothing to type or configure client-side.
(The API itself still carries permissive CORS headers, e.g. for scripting against it from
elsewhere — see "Setting up users and tokens" above — but the bundled web client no longer
offers a way to point at a different server.)

The first visit shows a **setup screen** since no account exists yet — pick a username
and password there to create the admin account (see "Setting up users and tokens" above
for the CLI alternative).

### Bare Node (≥ 22.18)

```sh
npm ci
npm run build          # builds the React client (client/dist/)
P2F_ROOT=/srv/files P2F_HOST=10.0.0.1 npm start
```

Then open the page and use the setup screen as above.

The server runs TypeScript directly via Node's native type stripping — no build step for
the backend.

## Configuration

| Variable           | Default     | Meaning                                                        |
| ------------------ | ----------- | -------------------------------------------------------------- |
| `P2F_ROOT`         | `./data`    | Directory to share — seeds the **default mount** (see "Multiple mounts and admin access") on every boot; mounted read-only in Docker as `/data` |
| `P2F_HOST`         | `127.0.0.1` | Bind address — **set this to your VPN IP**                      |
| `P2F_PORT`         | `8000`      | HTTP port: API, webseed and the web client                      |
| `P2F_TRACKER_PORT` | `8001`      | Legacy tracker port — no longer opened (the tracker is served only at `/tracker` on the main port); kept for compatibility |
| `P2F_PUBLIC_HOST`  | *(unset)*   | Host override for tracker/webseed URLs handed to clients (only needed behind port remapping; normally derived from each request's `Host` header) |
| `P2F_PUBLIC_URL`   | *(unset)*   | Public origin when behind a reverse proxy, e.g. `https://files.example.com` — see below |
| `P2F_DB`           | `./p2f.db`  | SQLite database for users/sessions/API tokens/download history/file hashes (`/config/p2f.db` in Docker) |
| `P2F_SEED_IDLE_MS` | `3600000` | Idle time (ms, no connected peers) before a seeded torrent is dropped from the WebRTC swarm (re-added on the next request). Default 1 h |
| `P2F_SEED_SWEEP_INTERVAL_MS` | `3600000` | How often (ms) the reaper sweeps for idle torrents. Default 1 h |
| `P2F_HASH_SCAN_INTERVAL_MS` | `900000` | Pause (ms) between background scans that hash new and changed files (see "Saved file hashes"). Default 15 min, `0` turns them off |
| `P2F_SECURE_COOKIES` | `auto`    | Mark auth cookies `Secure`: `auto` (derive from the effective scheme), `on`, or `off` |
| `P2F_TRUST_PROXY`  | `off`       | Trust `X-Forwarded-*` from a front proxy (needed for correct client IPs / `Secure` behind nginx) |
| `P2F_DISABLE_SYMLINKS` | `off`   | When `on`, symlinks are treated as if they don't exist — hidden from browsing/search and any path through one 404s. Default `off`: a symlinked file or folder that stays inside the shared root is followed and displayed like a regular one (with a small link badge), same as before this option existed |

## Behind a reverse proxy (nginx)

Set `P2F_PUBLIC_URL` to the public origin and bind the app to localhost:

```sh
P2F_HOST=127.0.0.1 P2F_PUBLIC_URL=https://files.example.com
```

In this mode the tracker WebSocket is served **on the main HTTP port at `/tracker`**, and
all URLs handed to clients (announce, webseed, magnet) use the public origin with the
right schemes (`https`/`wss` — plain `http`/`ws` would be blocked as mixed content on an
HTTPS page). nginx therefore needs exactly one upstream and two location blocks: a
WebSocket-upgrade one for `/tracker` and a plain one for everything else. A complete,
commented example lives in [`docs/nginx.example.conf`](docs/nginx.example.conf).

The same security rule applies one layer up: TLS is not authentication. Bind the nginx
listener to the VPN IP, or add auth (basic auth, client certs) at the proxy.

Behind a TLS-terminating proxy, also set `P2F_TRUST_PROXY=on` (so client IPs in the
activity log and the `Secure`-cookie decision honor `X-Forwarded-*`). If the proxy
terminates HTTPS but you don't set `P2F_PUBLIC_URL` to an `https://` origin, set
`P2F_SECURE_COOKIES=on` explicitly so session cookies are still marked `Secure`.

The tracker is served only on the main HTTP port at `/tracker`; no standalone tracker port
is opened, so nothing extra needs exposing through the proxy.

## Development

```sh
npm ci
npm run check   # typecheck server + client + OPFS worker
npm test        # API + auth + path-safety tests (node:test)
npm run e2e     # real-browser end-to-end: login, pause/resume, server-restart
                # resume, page-reload resume (OPFS), checksum
                # (needs: npm i --no-save playwright, and a Chromium binary)
```

CI (GitHub Actions, `.github/workflows/ci.yml`) runs the same three layers on every pull
request: typecheck + tests on Node 22 and 24, the browser end-to-end, and a Docker image
build.
`.github/workflows/docker-publish.yml` pushes the image to GHCR: on a published release
(version tags + `latest`) and on every push to `main` (`main` tag).

## Design decisions (v1)

- **Client-side React (Vite), no SSR** — the app's actual work (WebTorrent, OPFS, the
  service worker stream, the File System Access API) only runs in the browser, so
  server-rendering it would add a framework without removing any client-side code. There's
  no SEO or slow-network case either: this is a VPN-bound internal tool, always opened
  already authenticated to a known server. `client/` is a plain Vite + React + TypeScript
  project with two HTML entry points (the browser and the logs page); it builds to
  `client/dist/`, which the server serves as static files exactly like the old vanilla-JS
  client did.
- **Client served by the server process, same-origin only** — one container, one origin,
  zero setup or configuration: the page always talks to the origin it was loaded from,
  with no server address for a user to find or type in.
- **Embedded `bittorrent-tracker` over custom WebRTC signaling** — boring, maintained,
  and it's what WebTorrent already speaks; not worth replacing for a fixed 2-peer setup.
- **Webseed alongside WebRTC** — the `url-list` fallback costs nothing, uses the same
  verified-chunk machinery, and keeps downloads working even where the Node WebRTC
  native module (`node-datachannel`) can't be installed. If that module fails to load,
  the server logs a warning and runs webseed-only.
- **Built-in `node:sqlite` over better-sqlite3/sqlcipher** — zero native dependencies.
  The database stores only scrypt password hashes and SHA-256 token/session hashes, so
  at-rest encryption of the DB adds little; if you need it, put `P2F_DB` on an encrypted
  volume (sqlcipher would require a native build of a different driver).
- **Root entrypoint that drops to `node`** — the container starts as root only long
  enough to fix ownership of a bind-mounted `/config` (Docker auto-creates a missing
  bind-mount host directory as root, which the app's non-root user then can't write
  into), then `exec`s the actual server as `node` via `gosu`. Named volumes don't need
  this (Docker seeds them from the image, already owned by `node`), but bind mounts —
  `./config:/config`, the common case — do.
- **WebTorrent's own service worker for streamed saves, not a bespoke one** — it already
  implements exactly this (stream a torrent's data to a native download with no Blob),
  is what the library's own examples use, and is one less thing to maintain. The one
  non-obvious rule when using it: the anchor that triggers the download must **not**
  carry the HTML `download` attribute — the service worker's response already sets
  `Content-Disposition: attachment`, and setting both makes Chromium cancel the download
  outright (two competing "force download" signals on the same navigation).

## Limitations

- Large-file downloads only avoid an in-memory Blob when the page is loaded over a
  secure context (HTTPS or `localhost`) — see "Saving without running out of memory".
  A plain-HTTP VPN deployment (this project's default) falls back to a Blob, whose
  memory use scales with file size.
- First download of a file waits for the server to hash it (~disk read speed); metadata
  is cached afterwards.
- Transfer tokens expire after 6 h; a download paused longer than that resumes with
  fresh tokens on the next page load (or after re-clicking Download).
- The activity log is in-memory and unauthenticated requests aren't attributed to a
  user (only an IP) — it's an operational aid, not a security audit trail.
- No previews, no sync, no multi-peer swarming.
- A cross-mount move (or one that otherwise spans filesystems) isn't atomic: it falls back
  to copy-then-remove, so a crash mid-move can leave both a partial copy and the original.
- Download/upload history isn't mount-scoped: the path shown is relative to whichever
  mount the transfer happened in, without naming which one.
- Search is a name substring match over the current mount's tree (or every mount you can
  reach, via the API's `mount`-less form) — not file contents.
- `/api/logs` is admin-only; there's no finer-grained log visibility (e.g. a non-admin
  seeing only their own activity).
