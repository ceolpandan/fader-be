# Fader

Fader helps a Discogs collector browse releases and fade the ones they aren't interested in. It keeps its own copy of release details so browsing doesn't depend on live Discogs. A collector can also index a Discogs seller, which records which releases the seller has on sale so Explore can filter to them.

## Language

**Seller**:
A Discogs user whose marketplace inventory a collector asked us to index. Sellers are shared by every collector; the collector who starts a run lends their token and queue lane to it.
_Avoid_: Shop, store, vendor

**Inventory item**:
A release a seller had on sale when we last scanned them (one row per seller and release, however many copies they list). `active` while the seller lists it, `sold` once a scan that read the whole inventory no longer sees it; sold rows are purged after 30 days. Explore's `seller` filter keeps the active ones.
_Avoid_: Stock, product, listing

**Release**:
One specific Discogs release (a particular pressing or edition), identified by its Discogs release id.
_Avoid_: Record, album, product, item

**Master**:
The Discogs grouping of all versions of the same work. A release belongs to at most one master.
_Avoid_: Album, group

**Version count**:
How many stored releases share a release's master (1 without a master), which is how many releases fading its master clears. Stored on the release (`version_count`) and counted by the importer, not by Discogs. Explore sorts by it with `sort=-versions` and filters on it with `minVersions` and `maxVersions`.
_Avoid_: Edition count, master size

**Obtainability**:
How likely the music of a release can be had without buying that pressing, judged by the **other** versions under its master: **Digital** (one is on CD or File), else **Reissued** (one is a reissue, repress or remaster, or a vinyl of a later year), else **No sign** (also every release without a master), which is not proof there is no other way. CDr, unofficial and missing versions count for nothing, and neither do prices, tracklists, digital stores or the release's own formats. Stored on the release (`obtainability`) and worked out from stored releases only. `obtainableFirst=true` keeps vinyl and lists by it, the chosen sort applying within each level. See `docs/adr/0013-obtainability.md`.
_Avoid_: Accessibility (that is WCAG), Availability (that is copies for sale), rarity (that is wants per have)

**Every version on vinyl**:
A release on vinyl and nothing else whose master has no stored version on another medium (a release without a master is its own only version). Box Set and All Media are packaging, not a medium; missing and unofficial versions count for nothing. Stored on the release (`every_version_vinyl`); `everyVersionVinyl=true` keeps only these.
_Avoid_: Vinyl only (that is the Format filter or Obtainable first, which look at the release's own formats), vinyl exclusive

**Shuffle**:
The default order of Explore's deck: a fixed ring of every release, entered at a chosen start. Each release has a `shuffle_key`, a hash of its id spread over 0 to 2³²−1 (a generated column, indexed); a shuffle with start `s` lists the releases with `shuffle_key >= s` in key order, then wraps to those below `s`, and ends where it began. The same start always gives the same order, so a deck resumes from its URL; Explore picks a new start on a fresh visit and on Reshuffle, and keeps it across filter changes. Pages by cursor like the other deck orders. See fader-ui `docs/adr/0005-explore-is-a-deck.md`.
_Avoid_: Random, randomise (nothing is drawn per request)

**Release detail**:
What we show about one release on its release card: title, artists, tracklist and video links.
_Avoid_: Release info, release page

**Video link**:
A video Discogs attaches to a release, mostly YouTube.
_Avoid_: Audio link, media link

## Discogs access

**Discogs queue**:
The paced lanes every Discogs request goes through, one per collector (each token has its own rate limit), so we stay under Discogs' rate limit.
_Avoid_: Job runner

**Pause**:
When Discogs errors (429 or a network failure; a 5xx too, once it keeps happening) the collector's lane stops and retries the same job after 1, 2, 4, 8, then 10 minutes, or after Discogs' `Retry-After` when longer. A pause costs the job no attempts. After about an hour of continuous failure the queue gives up and every unfinished run ends in error.
_Avoid_: Rate-limit wait, throttle

**Set aside**:
A job whose release Discogs answers with a 5xx is retried at the queue's normal pace, without a pause, up to 3 tries in all; then it is marked failed (its job row keeps the error, counted as `failed` on the run) and the lane moves on. If 5 jobs in a row are set aside with no success between, it is an outage rather than bad releases: they go back to pending and the lane pauses.
_Avoid_: Dead letter, skip

**Inline request**:
Work a person is actively waiting on, such as a fade's lookup. It goes ahead of background work in the Discogs queue.
_Avoid_: Priority job, foreground job

## Seller indexing

**Indexing** (a seller):
Reading a seller's whole marketplace inventory and fetching every release in it that is not stored yet or has no Discogs details yet (only the data dump's row). Running it again for the same seller is a re-index. One **run** per start; a run can end successfully even when some releases failed to fetch.
_Avoid_: Crawl, scrape, sync

**Scan**:
The first phase of indexing: walking the seller's inventory pages to record which releases they have, in scan jobs that run ahead of enrichment. Fetching the releases that are not stored or not enriched yet starts as each scan pass ends.
_Avoid_: Crawl

**Scan pass**:
One sorted walk over a seller's inventory within a scan. Discogs serves only the first 100 pages (10,000 items) per sort order, so a scan keeps walking further sorts (artist, listed, label, catno, item, price, audio), each ascending then descending, until it has seen every item or run out of passes. A pass ends **capped** when Discogs refuses to paginate any further, and **failed** when a page kept failing. See `docs/adr/0012-seller-inventory-scan.md`.
_Avoid_: Round, sweep

**Coverage**:
How many of a seller's inventory items a scan reached: distinct items seen in the run, out of Discogs' listing total while the scan is still short of it. Once the scan has read as many distinct listings as Discogs reports, the total becomes the distinct item count, so our counts can be lower than Discogs' own: several copies of a release are one inventory item here, by design.
_Avoid_: Completeness, progress

**Remove** (a seller):
Delete a seller and what hangs off it (inventory links, scan passes, queued jobs), stopping any run in progress. Releases stay, and so do fades. It is also how a collector cancels indexing.
_Avoid_: Delete, forget, cancel, stop

## Enrichment

**Enrichment run**:
A collector's fetch from the Discogs API, with their own token, of the releases a saved filter shows, to store each one's community rating and refresh its details. One active run per collector; only the latest is kept. Skips faded releases and, unless fresh, releases already enriched. See `docs/adr/0008-enrichment-runs.md`.
_Avoid_: Scan, indexing

**Fresh enrichment**:
An enrichment run that also re-fetches releases enriched before and overwrites them (and releases marked missing).
_Avoid_: Re-index, force

**Enriched release**:
A release an enrichment run has fetched from the Discogs API (it has an `enriched_at`). `enriched=only` on the release list keeps only these. The filter options are not narrowed to them: the Enriched page offers the same static list as Explore (fader-ui#112).
_Avoid_: Rated release, indexed release

**Raw release**:
The Discogs response an enrichment fetch got for a release, kept whole as JSON text in `release_raw` (without `images`, `master_url` and any `resource_url`) so a field can become a filter later without refetching. One row per release, overwritten by the next enrichment unless Discogs's `date_changed` is unchanged; no row means the release has not been stored yet (fader-ui#149).
_Avoid_: Cache, snapshot, payload

**Missing release**:
A release an enrichment run found Discogs no longer has (a 404 after retries). It is marked `missing_at` and Explore hides it; a fresh enrichment clears the mark if Discogs finds it again.
_Avoid_: Deleted release, dead release

## Hiding

**Fade**:
Setting aside a release a collector isn't interested in, together with its master and every other version under that master. Fades belong to the collector who made them. The extension dims faded releases on Discogs pages.
_Avoid_: Block, ignore

**Unfade**:
Remove a fade, which brings back the release, its master and every other version under that master. A fade is stored per master (or per release without one), so unfading any version unfades them all.
_Avoid_: Restore

**Hidden**:
A release the collector already has (it is in their **Collection**) or wants (it is on their **Wantlist**), so they have no use for it in Explore. Stored per collector (`hidden_releases`), written by the **Sync**. It is never a **Fade**, and a fade is never hidden: the sync deletes the release's own fade, and the other versions are covered by the master fade it writes. Hiding is exact-release. Adding a release to the **Wantlist** from Explore (`PUT /wantlist/{releaseId}`) also hides it at once and fades its master, as the sync would, without waiting for a sync (fader-ui#167). Reading it (Explore, the "Show hidden releases" setting) is fader-ui#118.
_Avoid_: Owned, excluded, blocked

**Pass**:
A collector's decision to move on from a release in Explore without fading it. Stored per collector and exact-release (like **Hidden**, unlike a **Fade**), it applies in every selection: a passed release stays out of decks until a deck runs out, when the collector can revisit the passed releases matching the selection. Revisiting keeps the pass until the release is faded or unpassed; a fade covering it, a **Blind buy** or a **Wantlist** add ends it. The Revisit deck is `GET /releases/deck?passed=only`. Stored in `passes`. Not undoable from a toast; unpass by pressing Pass again on its card (Previous in the deck goes back to it) or from History. fader-ui#167, fader-ui `docs/adr/0006-decisions-and-history.md`.
_Avoid_: Skip (a queue word), next, dismiss, ignore

**Unpass**:
Remove a pass, so the release can come up in decks again.
_Avoid_: Restore, unskip

**Blind buy**:
A collector's mark on a release for which no recorded media can be found anywhere online, so the only way to hear it is to buy it. Stored per collector and exact-release; a release marked blind buy leaves Explore's decks and is listed under History's Blind buy tab. It is a mark, not a purchase: Fader buys nothing. Stored in `blind_buys`; it ends a **Pass** on the release. fader-ui#167.
_Avoid_: Unheard, no-audio, mystery buy

## Collection and wantlist

**Collection**:
The releases in a collector's Discogs collection, as the last **Sync** saw them: one per release, whatever the number of copies or folders. Per collector (`collection_items`); a release not in the catalogue is kept.
_Avoid_: Library, owned releases, haves

**Wantlist**:
The releases on a collector's Discogs wantlist, as the last **Sync** saw them, with when each was added. Per collector (`wantlist_items`); a release not in the catalogue is kept. Explore's Wantlist button adds a release on Discogs (through the **Discogs queue**) and to this copy at once, so it is **Hidden** before the next sync (fader-ui#167).
_Avoid_: Wants, wishlist

**Availability**:
How many copies of a release are for sale on Discogs (`num_for_sale`). The wantlist payload does not carry it, so it comes from a release fetch; stored on the release and shown for wantlist items (fader-ui#143, fader-ui#144). Fader has no sellers, so it is a count and nothing more.
_Avoid_: Stock, inventory, listings

**Lowest price**:
The cheapest current price for a release on Discogs (`lowest_price`). Discogs prices `GET /releases/{id}` in the marketplace currency of the account whose token fetched it and ignores `curr_abbr` there, so the fetch stores that currency's code next to the price (`lowest_price_currency`), read from the account's profile (`curr_abbr`), kept on `discogs_tokens.currency` and read again once a day, so a currency changed on Discogs is followed within a day; a price already stored keeps the code it came with. Stored by the same fetch as **Availability**; null when Discogs sent none. Fader shows every price in one currency, euro (`PRICE_CURRENCY`): the API returns `lowestPrice` only when the stored currency is EUR, with `lowestPriceCurrency`, and null otherwise, never a number in another or an unknown currency (fader-ui#154). Fader has no sellers, so it is a number and a currency and nothing more.
_Avoid_: Price, cost, asking price

**Cover**:
A release's cover image, kept as the URL of its Discogs thumbnail (`thumb`) and nothing else: Fader stores no image bytes. Written by an enrichment fetch; null until then or when Discogs has no image, in which case the UI shows a generated gradient instead.
_Avoid_: Artwork, image, thumbnail (the field is `thumb`)

**Wantlist folder**:
A named group a collector puts wantlist items in, kept only in Fader and never sent to Discogs. A release is in at most one folder; adding it to another moves it. Names are trimmed, 1-50 characters and unique per collector ignoring case. Per collector (`wantlist_folders`, membership in `wantlist_folder_items`). A release that leaves the **Wantlist** (sync, fade, removal on Discogs) loses its membership; deleting a folder un-folders its items. A folder's count is of the items on the wantlist now. fader-ui#146.
_Avoid_: Category (a UI filter term), list, tag

**Unmatched**:
A wantlist item whose release has no row in `releases` yet (its enrichment, fader-ui#143, has not run or Discogs answered 404). It is shown on the wantlist page's Unmatched tab with the title and artists the Discogs payload gave and a source label ("Discogs wantlist"); it moves to the Wantlist tab once the release is stored. Later imports reuse the tab with their own per-collector source label, never stored on `releases`.
_Avoid_: Orphan, missing (missing is an enrichment term: Discogs no longer has the release)

**Sync**:
A collector's on-demand fetch of their **Wantlist** and then their **Collection** from Discogs, with their own token, as one job at queue priority 5. It writes nothing until every page is in, then in one transaction mirrors both lists, hides every release on either, deletes the release fade on each, and fades the master of each (unless the collector already did) so that every other version fades too. A release that leaves both lists loses its hidden row; the master fade stays. A failed sync leaves the previous data as it was. See `docs/adr/0009-collection-wantlist-sync.md`.
_Avoid_: Import, scan, refresh

## Digital stores

**Digital store**:
A place a release can be bought digitally: Bandcamp now, Traxsource or Beatport possibly later. Each is an adapter behind one check (`src/digital/`, `docs/adr/0011-digital-store-strategy.md`). Fader has no sellers, so a digital store is somewhere to look and nothing more.
_Avoid_: Shop, seller, marketplace, source

**Digital match**:
What checking one release against one **Digital store** found, stored once per release and store and shared by every collector (`digital_matches`): `album` (the release is there, with the album's URL), `tracks` (some of its tracks are, each with its Discogs position, title and URL, beside how many tracks were searched) or `none` (kept so a rescan can skip it). A hit counts when its title matches (ignoring case, accents, punctuation and a trailing "(Original Mix)") and its artist is one of the release's. Only a wantlist item with a `releases` row can be checked; an **Unmatched** one is skipped. fader-ui#160.
_Avoid_: Availability (that is Discogs copies for sale), stock, listing, release on Bandcamp

**Digital scan**:
A run that checks the wantlist items against a **Digital store**, one request at a time, 1.2 s apart (fader-ui#161). It checks the items that have a release stored and no **Digital match** yet (a recheck takes the others too); **Unmatched** items are skipped and counted. A single item can also be checked on its own from its card (fader-ui#160), and that check goes ahead of the scan's next request. One scan is active per collector and store, and only the latest is kept (`digital_scans`). Its status is `running`, `paused` (the store erred; the same item is tried again after the **Pause** steps), `needs-session` (the store refused the **Store session**; it carries on from where it stopped once a fresh curl is pasted, and a server restart leaves it here too), `done`, `cancelled` or `failed`. Progress counts requests, not items: an album found costs one, a miss costs one plus one per track.
_Avoid_: Crawl, index

**Store session**:
The curl a collector pasted from their browser, parsed into the headers and cookies a **Digital store** is searched with, kept in memory for 24 hours per collector and store and never stored on disk. The login cookies are dropped: searching needs no login. When the store refuses it (a bot challenge or a 403), the collector pastes a fresh one.
_Avoid_: Login, credentials, cookie jar

## Who uses it

**Saved filter**:
A filter a collector kept on Explore: a name and the Explore URL query (without the page, sort kept). Per collector, unique on the query, no cap. Stored in `saved_filters` and carried over by the dump import, like fades.
_Avoid_: Preset, bookmark

**Last selection**:
The Explore URL query a collector last browsed (without the page, the open release, the scrape view and the Shuffle start), where `/explore` with no params takes them back to. One per collector, replaced on every change; empty means every release. Stored in `user_settings.last_selection`, read and written through `/settings/last-selection`, and carried over by the dump import with the other settings.
_Avoid_: Last filter, session

**Scrape**:
A named list of `Artist - Title` lines a collector uploaded (a shop's stock, say), matched to releases when both the artist and the title are the same after ignoring case, accents and punctuation. A line that fits several pressings takes all of them; a line that matches nothing is kept as unmatched. Per collector, unique on the name; Explore filters by it and shows the unmatched lines. The matched releases are shared catalogue rows, so enriching them benefits every collector. Stored in `scrapes`, `scrape_releases` and `scrape_unmatched`, and carried over by the dump import.

A collector with a Discogs token also has each unmatched line searched on Discogs after the upload (a `scrape_search` job, ahead of enrichment): the line as written, minus special characters, and the first release Discogs returns links to it. Such a match carries a marker until the collector commits it, and can be unlinked, which returns the line to unmatched as rejected. A hit the catalogue lacks is fetched first, so it counts as enriched. Stored in `scrape_search_matches`.
_Avoid_: Import, upload (for the list itself), wishlist

**Collector**:
A person using Fader to browse releases. Each collector has their own fades.
_Avoid_: User, customer

**Extension**:
The Chrome extension (`fader-fe`) that dims a collector's faded releases while they browse Discogs.
_Avoid_: Plugin, add-on
