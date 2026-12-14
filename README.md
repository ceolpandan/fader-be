# fader-be

Backend service for the Discogs Fader extension. Owns our own DTOs and acts as the
boundary between the extension and Discogs' API — the extension never calls Discogs
directly. Only exposes what the extension needs (release/master id, title, etc.), not Discogs' full payloads.

Stores the releases it fetches in a local database, through a Discogs-rate-limited
request queue, and lists and filters them for `fader-ui`. A collector can also index a Discogs
seller's marketplace inventory (see `docs/adr/0012-seller-inventory-scan.md`).

## Run locally

```
npm install
npm run db:migrate
npm run dev
```

Server starts on `http://localhost:3000` (override with `PORT`).

- Swagger UI: `http://localhost:3000/docs`
- Raw OpenAPI spec (JSON): `http://localhost:3000/docs-json`
- Health check: `http://localhost:3000/health`

### Discogs proxy endpoints

- `GET /releases/:id` — proxies `https://api.discogs.com/releases/:id`
- `GET /masters/:id` — proxies `https://api.discogs.com/masters/:id`
- `POST /fade` — resolves a release/master id to every sibling id that should fade together

### Stored releases

- `GET /releases/deck` — one batch of Explore's deck: the releases of a selection (the filters) in a triage order, after a keyset cursor
- `GET /releases/count` — how many releases that deck holds
- `GET /releases/filter-options` — the genres, styles, formats and countries the filter dialog offers, most common first

### Seller indexing

- `POST /sellers/:username/index` — start (or re-trigger) indexing a seller's inventory with the collector's own token (409 `token_required` without one)
- `GET /sellers` — the indexed sellers, with their for-sale and faded counts and their coverage
- `GET /sellers/:username` — status and progress of the current run, with its scan passes
- `DELETE /sellers/:username` — remove a seller and stop its run
- `GET /releases/deck?seller=<username>` — Explore's filter: only what the seller lists for sale now

### Discogs token

- `GET`, `PUT` and `DELETE /settings/discogs-token` — a collector's own Discogs personal access token, checked with Discogs on save and stored encrypted (write-only). Needs `TOKEN_ENCRYPTION_KEY` (see `.env.example`).

### Enrichment

- `GET /enrichment/preview?query=&fresh=` — how many releases a run of an Explore query would fetch, and the cap
- `POST /enrichment/run` — start a run (`{ query, fresh }`); 409 `token_required` or `run_active`, 422 `too_many_releases`
- `GET /enrichment/run` — the active run, or the last one, with counts, the pause and the not-found releases
- `POST /enrichment/run/cancel` — drop the queued fetches of the active run
- `POST /releases/:id/refresh` — fetch one release now

See `docs/adr/0008-enrichment-runs.md`. `ENRICH_MAX_RELEASES` caps one run (see `.env.example`).

### Discogs profile and sync

- `GET /me/discogs-profile` — the cached profile (username, collection and wantlist counts, `lastSyncedAt`) and the sync state (`sync.status`: `idle`, `running`, `failed`); fetches nothing
- `POST /me/discogs-profile/counts` — fetch the two counts without syncing
- `POST /me/discogs-profile/refresh` — start the sync of the collection and wantlist (202, poll the GET): it mirrors both lists, hides the releases on them and fades their masters. See `docs/adr/0009-collection-wantlist-sync.md`

### Digital stores

- `PUT /digital/:store/session` — paste the curl a store is searched with (kept in memory for 24 h)
- `POST /digital/:store/matches` — check one wantlist item (`{ releaseId }`); 409 `store_session_required`
- `POST /digital/:store/scan` — scan the whole wantlist (`{ recheck }`); 409 `store_session_required` or `scan_active`
- `GET /digital/:store/scan` — the active scan, or the last one, with counts, the requests left and the time left
- `POST /digital/:store/scan/cancel` — stop the active scan

See `docs/adr/0011-digital-store-strategy.md`.

### Saved filters

- `GET /saved-filters`, `POST /saved-filters` (409 when the collector already saved that query), `PATCH /saved-filters/:id` (rename) and `DELETE /saved-filters/:id`

There is no server-wide Discogs token: every Discogs request uses the signed-in collector's own
personal access token (saved in Settings), through that collector's own queue lane, so each token
has its own 1.1 s pacing and pause. A fade that needs a Discogs lookup is refused (409) until the
collector has saved a token. `DB_PATH` controls where the SQLite database file lives (defaults to
`./data/fader.sqlite`); a leftover `DISCOGS_TOKEN` in `.env` is ignored.

## Scripts

- `npm run dev` — start with hot reload (`ts-node-dev`)
- `npm run build` — compile to `dist/`
- `npm start` — run compiled `dist/index.js`
- `npm test` — run the test suite (Vitest)
- `npm run test:watch` — Vitest in watch mode
- `npm run typecheck` — `tsc --noEmit`
- `npm run lint` — ESLint over `src/`
- `npm run db:generate` — generate a Drizzle migration from `src/db/schema.ts`
- `npm run db:migrate` — apply migrations to the SQLite file at `DB_PATH`
- `npm run db:import -- <releases.xml> <new.sqlite> [--carry-over old.sqlite] [--sample 1000x6]` — build a new database from the Discogs dump (see `docs/adr/0007-catalogue-from-data-dump.md`)
- `npm run db:requeue-raw -- [uid] [--limit N] [--dry-run]` — queue a `release_detail` job for each enriched release that has no `release_raw` row, the collector's wantlist and collection first; the server's queue carries them out once it is running (fader-ui#151)
- `npm run bench:deck -- [db path] [uid]` — time Explore's deck (first batch, next batch, count) on a real catalogue, broad to narrow selections; migrate the file first (fader-ui#166)

## Layout

```
src/
  index.ts           entrypoint: wires the db, queue, job handlers, starts the server
  app.ts             express app + middleware wiring
  discogs-client.ts  fetch wrapper for the real Discogs API
  db/                Drizzle schema (releases, fades, master_versions,
                     discogs_queue_jobs, user_settings, saved_filters) + db client
  queue/             generic rate-limited, durable job queue (DiscogsQueue)
  indexing/          queue job handlers: release detail, fade lookup, Discogs sync
  digital/           digital stores (Bandcamp) behind one check, store sessions, paced lane
  routes/            releases.ts, masters.ts, fade.ts, saved-filters.ts, settings.ts, discogs-profile.ts
  types/             raw Discogs API response types
  dto/               our DTOs (all Discogs release/master fields kept for now) + mappers
  docs/              openapi.yaml served via Swagger UI
drizzle/             generated SQL migrations — source of truth for the DB schema
```
