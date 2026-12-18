# Halcyon ops runbook — fronts, cloaking, relays & distribution

The public [`README`](../README.md) covers the open-source core (the `server.js`
proxy + `public/` app + the Caddy/Compose origin). **This** doc covers the
operational layer that isn't in the README: how front-links are built, cloaked,
relayed, deployed to each host, and distributed through the gate.

> **Secret hygiene:** the per-build **tunnel path** is a secret (`.gitignore`s
> `*.wisppath` — "the random path a filter must not learn"). Never commit a live
> tunnel path or paste it into this doc. It lives only in the built front
> (`.wisppath`) and the matching relay. Gate keys and SA keys stay out of git too.

---

## 1. The model

**One backend, many fronts.** A single origin runs the real proxy
(`api.studybuddy.website`, the OVH VPS — see [`vps` deploy notes](README.md)).
Every "link" we hand out is a *front*: a host that serves the app shell + the PoW
gate and sends the proxy's tunnel + auth back to that one backend. A blocked front
is swapped for another; the backend never moves.

Fronts come in **three archetypes**:

| Archetype | Who serves the tunnel | Backend visible to the device? | `/wisp/` string on the wire? |
|---|---|---|---|
| **Same-origin (backend box)** | the backend itself | n/a (it *is* the backend) | renamed to a random path |
| **Relay** (CF Worker / Deno Cloud Run) | the relay host, server-side | **no** — hidden behind the relay | **no** — random path |
| **Static + external relay** (GCS / Firebase / jsDelivr / Cloud Fn) | a *separate* relay the static front points at | **no** | **no** |

The last two are what beat **Linewize**: Linewize kills WebSockets whose path
contains `wisp` *and* fingerprints the Scramjet SW↔page RPC keys. Both signatures
are removed (random tunnel path + cloak Pass 2b). A plain static front that talks
**directly** to the backend on `/wisp/` is fine against domain-only filters but
**not** Linewize-proof — it needs a relay.

---

## 2. The cloak — `cloak-front.mjs`

```
node deploy/cloak-front.mjs <dir> <brand>     # brand "halcyon" keeps the name
```

Shared post-processing run on every front after assembly:

- de-signature the Scramjet/`scram` identifiers and (optionally) re-brand,
- **Pass 2b**: scrub the 5 Scramjet SW↔page RPC message keys (the Linewize trigger),
- DOM masking + skeleton file renames.

Called by `build-vps-front.sh`, `build-cf-front.sh`, and `build-relay.sh`
automatically. For a **static + external-relay** front you run it yourself (step 3
below).

---

## 3. Which build script for which host

```
deploy/build-front.sh      <backend> [out] [base]        static shell only (tunnel on /wisp/)
deploy/build-vps-front.sh  [brand]                        cloaked same-origin front the VPS serves
deploy/build-cf-front.sh   <backend> <out> [brand] worker|pages   cloaked CF relay (same-origin)
deploy/build-relay.sh      <backend> [out] [brand]        cloaked Deno relay (Cloud Run / Deno Deploy)
deploy/patch-static.mjs    <out> <tunnel>                 rewire a static front onto an external relay
```

- `base` in `build-front.sh`: `""` for an **origin-root** host (appspot, Pages,
  `<bucket>.storage.googleapis.com`); `"/<bucket>"` for a **sub-path** host
  (`storage.googleapis.com/<bucket>/`, so the SW scope is `/<bucket>/`).
- `build-cf-front.sh` emits a self-contained relay: `worker` mode →
  `worker.js` + `wrangler.toml` + `public/`; `pages` mode → `_worker.js` beside
  the static files.

### Static host that needs an EXTERNAL relay (GCS, Firebase, jsDelivr)

A static bucket can't relay a WebSocket, so it points at a relay host (a CF Worker
or Deno Cloud Run relay built with `build-cf-front.sh`/`build-relay.sh` whose job
is just to relay). Build the static front against the **relay URL**, then use
`patch-static.mjs` — **not** a hand-rolled `perl` — because it also hardens the
`proxy.js wispUrl()` fallback to the relay host, which a bare `/wisp/` sed misses:

```bash
RELAY="https://<relay-host>"          # the relay's origin (serves /challenge,/auth + tunnel)
TUN="<random-tunnel>"                 # must match the relay's tunnel path; keep it out of git
bash deploy/build-front.sh "$RELAY" dist/gcs-front ""      # base "" = virtual-hosted bucket
node deploy/cloak-front.mjs dist/gcs-front halcyon
node deploy/patch-static.mjs dist/gcs-front "$TUN"         # /wisp/ -> /<tun>/ AND fallback fix
```

Then deploy (GCS example):

```bash
gcloud storage rsync -r --delete-unmatched-destination-objects dist/gcs-front gs://<bucket>
gcloud storage objects update "gs://<bucket>/scram/<name>.wasm" --content-type=application/wasm
gcloud storage objects update "gs://<bucket>/index.html" --cache-control="no-cache, max-age=0"
```

> **wasm content-type** must be set explicitly — gsutil mis-detects `.wasm` as
> octet-stream and the WASM instantiate fails. **index.html** must be `no-cache`
> or a stale shell survives rebuilds. Bucket names must be **dot-free** (so the
> `*.storage.googleapis.com` wildcard cert validates), and the link must include
> `/index.html` (the XML endpoint has no dir index). See
> [`reference_halcyon_gcs_fronts`] in memory for the full GCS notes.

### Same-origin CF relay (the front host IS the relay)

```bash
deploy/build-cf-front.sh https://api.studybuddy.website cfbuild halcyon worker
cd cfbuild && npx wrangler deploy        # or: pages mode + wrangler pages deploy
```

### Deno relay on Cloud Run

```bash
deploy/build-relay.sh https://api.studybuddy.website dist/relay halcyon
gcloud run deploy <name> --source dist/relay --region us-central1 --allow-unauthenticated --port 8080
```

Live Deno relays: `studyroom`, `studyloft` (Cloud Run). `halcyon-front` on Cloud
Run is the **Node Cloud Function** (`cloudfn/`), not a Deno relay.

### VPS same-origin front

```bash
deploy/build-vps-front.sh halcyon      # -> front-dist/ (+ .wisppath)
```
`server.js` reads `front-dist/.wisppath` to mount the tunnel on its random path.

---

## 4. ⚠️ Relay coupling (the one fragile thing)

A static-front's tunnel path is **baked into its shipped bytes** and must equal
its relay's tunnel path. If you redeploy a relay and it gets a **new** random
path, **every static front pointing at it breaks** until rebuilt + re-uploaded
with the new path. So:

- don't casually redeploy a relay that static fronts depend on;
- if you must, rebuild **all** dependent fronts with the new `<tunnel>` and
  re-upload;
- a dedicated relay per front-group limits the blast radius. (The GCS buckets use
  their own dedicated CF relay for exactly this reason — a shared relay with
  drifted source failed their cross-origin tunnel.)

---

## 5. Distribution — the gate KV

Links are served from the **gate's KV**, read live (no redeploy). The hub
(`hub/links.json`) is only a public teaser.

- **Normal path:** staff run the bot's `/addlink` (needs ManageGuild). The bot
  POSTs to the gate and auto-announces the new link in `#which-link`.
- **Direct write** (same endpoint the bot uses — `GATE_LINKS_URL`, i.e.
  `…/bot/links?key=<secret>`, which lives in `ops-console/app.yaml`, never git):

  ```bash
  # op:add is an UPSERT — re-POST an existing url to update its filters in place
  curl -s "$GATE_LINKS_URL" -H 'content-type: application/json' \
    -d '{"op":"add","link":{"url":"https://…/index.html","host":"…","filters":["Linewize","iBoss"]}}'
  ```

- `filters` = the list of network content checks a link is confirmed to clear (shown by
  `/links` and used by its filter-search). Determine coverage with Filter Fleet
  (`/check`), and only tag **Linewize** once the front is genuinely relay-backed.

See [`reference_halcyon_link_distribution`] in memory for the KV-vs-hub split.

---

## 6. Build artifacts

Everything under `dist/` and `front-dist/` is **generated** by the scripts above
and is `.gitignore`d — regenerate, never commit. Safe to `rm -rf dist front-dist`
anytime; the next build recreates what you need.
