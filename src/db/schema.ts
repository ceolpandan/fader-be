import { sql } from "drizzle-orm";
import { sqliteTable, integer, real, text, primaryKey, index, uniqueIndex } from "drizzle-orm/sqlite-core";

export interface ReleaseFormat {
  name: string;
  descriptions: string[];
}

export interface ReleaseArtistStub {
  id: number;
  name: string;
}

export interface ReleaseTrack {
  position: string;
  title: string;
  duration?: string;
}

export interface ReleaseLabel {
  id: number;
  name: string;
  catno?: string;
}

/** A video as the Discogs dump lists it, without its description. */
export interface ReleaseVideo {
  src: string;
  title?: string;
  duration?: number;
}

/**
 * The Electronic catalogue, filled from the Discogs data dump by `npm run db:import`. The side
 * tables below are kept in step with `genres`, `styles` and `formats` by triggers (migration
 * `0021`), and `track_count`, `artist_sort` and `format_sort` are generated, so writing a row is
 * enough. Indexes serve the Explore sorts and filters (fader-ui#103, fader-ui#105). The rating,
 * `enriched_at` and `missing_at` columns are only ever written by an enrichment run, and the
 * dump import keeps existing rows as they are (`0007-catalogue-from-data-dump.md`).
 */
export const releases = sqliteTable(
  "releases",
  {
    id: integer("id").primaryKey(),
    title: text("title").notNull(),
    year: integer("year"),
    country: text("country"),
    genres: text("genres", { mode: "json" }).$type<string[]>().notNull(),
    styles: text("styles", { mode: "json" }).$type<string[]>().notNull(),
    formats: text("formats", { mode: "json" }).$type<ReleaseFormat[]>().notNull(),
    masterId: integer("master_id"),
    labels: text("labels", { mode: "json" }).$type<ReleaseLabel[]>().notNull().default([]),
    artists: text("artists", { mode: "json" }).$type<ReleaseArtistStub[]>().notNull(),
    tracklist: text("tracklist", { mode: "json" }).$type<ReleaseTrack[]>().notNull().default([]),
    videos: text("videos", { mode: "json" }).$type<ReleaseVideo[]>().notNull().default([]),
    /** Discogs community rating, from an enrichment run (fader-ui#109); null until enriched. */
    ratingAverage: real("rating_average"),
    ratingCount: integer("rating_count"),
    /** How many collectors have / want the release on Discogs; null until enriched with them. */
    haveCount: integer("have_count"),
    wantCount: integer("want_count"),
    /** How many copies are for sale on Discogs when the release was last fetched; null until then (fader-ui#143). */
    numForSale: integer("num_for_sale"),
    /** When `numForSale` was last fetched; the wantlist refresh skips a release fetched within a day. */
    numForSaleAt: integer("num_for_sale_at", { mode: "timestamp" }),
    /** The cheapest current price on Discogs, in the fetching account's currency; null until enriched with it. */
    lowestPrice: real("lowest_price"),
    /** The currency code of `lowestPrice` (the fetching collector's, e.g. "EUR"); null when there is no price or it is not known (fader-ui#154). */
    lowestPriceCurrency: text("lowest_price_currency"),
    /** The release's cover thumbnail URL on Discogs; null until enriched, or when Discogs has none. */
    thumb: text("thumb"),
    /** When an enrichment run last refreshed the row from the Discogs API. */
    enrichedAt: integer("enriched_at", { mode: "timestamp" }),
    /** When an enrichment run found Discogs no longer has the release; Explore hides it. */
    missingAt: integer("missing_at", { mode: "timestamp" }),
    /**
     * How many stored releases share this release's master (1 without one): what fading its
     * master clears. Counted by `refreshVersionCounts`, which the importer runs after the load.
     */
    versionCount: integer("version_count").notNull().default(1),
    /**
     * How likely the music can be had without buying this pressing, by the other versions under
     * its master (`OBTAINABILITY`, the lower the likelier; the default is "no sign"). Kept by
     * `refreshObtainability` after an import and `refreshReleaseObtainability` after a fetch.
     */
    obtainability: integer("obtainability").notNull().default(2),
    /**
     * Whether this release and every other stored version under its master is on vinyl and nothing
     * else. Kept by `refreshEveryVersionVinyl` after an import and
     * `refreshReleaseEveryVersionVinyl` after a fetch.
     */
    everyVersionVinyl: integer("every_version_vinyl", { mode: "boolean" }).notNull().default(false),
    trackCount: integer("track_count").generatedAlwaysAs(sql`json_array_length(tracklist)`, { mode: "virtual" }),
    artistSort: text("artist_sort").generatedAlwaysAs(sql`json_extract(artists, '$[0].name')`, { mode: "virtual" }),
    formatSort: text("format_sort").generatedAlwaysAs(sql`json_extract(formats, '$[0].name')`, { mode: "virtual" }),
    /**
     * The release's place on the Shuffle ring: its id through a multiplicative hash (Knuth's
     * 2654435761), mod 2^32. Odd multiplier, so distinct for every id below 2^32. Virtual, so adding
     * it rewrote no rows; its index stores it. See fader-ui docs/adr/0005-explore-is-a-deck.md.
     */
    shuffleKey: integer("shuffle_key").generatedAlwaysAs(sql`(id * 2654435761) % 4294967296`, { mode: "virtual" }),
  },
  (table) => [
    index("releases_master_id_idx").on(table.masterId),
    index("releases_title_idx").on(table.title, table.id),
    index("releases_year_idx").on(table.year, table.id),
    index("releases_artist_sort_idx").on(table.artistSort, table.id),
    index("releases_format_sort_idx").on(table.formatSort, table.id),
    // Serves the track-count sort, which puts releases with no tracks last.
    index("releases_track_count_idx").on(sql`(${table.trackCount} = 0)`, sql`${table.trackCount} DESC`, table.id),
    index("releases_country_idx").on(table.country, table.id),
    // Serves the most-versions-first sort.
    index("releases_version_count_idx").on(sql`${table.versionCount} DESC`, table.id),
    // Serves the rating sort, which puts releases that were never enriched last.
    index("releases_rating_idx").on(sql`(${table.ratingAverage} IS NULL)`, sql`${table.ratingAverage} DESC`, table.id),
    // Serve the deck's orders (src/read/deck.ts), each walked in order from a keyset cursor.
    index("releases_shuffle_key_idx").on(table.shuffleKey, table.id),
    index("releases_deck_rating_idx")
      .on(table.ratingAverage, table.id)
      .where(sql`${table.ratingAverage} IS NOT NULL`),
    index("releases_deck_rarity_idx")
      .on(sql`(${table.wantCount} * 1.0 / MAX(${table.haveCount}, 1))`, table.wantCount, table.id)
      .where(sql`${table.haveCount} IS NOT NULL AND ${table.wantCount} IS NOT NULL`),
    // Serves the wantlist's fewest-for-sale-first sort, which puts releases with no count last.
    index("releases_num_for_sale_idx").on(sql`(${table.numForSale} IS NULL)`, table.numForSale, table.id),
    // Serves the haves/wants filters, which only ever match the few enriched releases.
    index("releases_have_count_idx")
      .on(table.haveCount, table.id)
      .where(sql`${table.haveCount} IS NOT NULL`),
  ],
);

export const releaseGenres = sqliteTable(
  "release_genres",
  { releaseId: integer("release_id").notNull(), genre: text("genre").notNull() },
  (table) => [
    uniqueIndex("release_genres_genre_idx").on(table.genre, table.releaseId),
    index("release_genres_release_idx").on(table.releaseId, table.genre),
  ],
);

export const releaseStyles = sqliteTable(
  "release_styles",
  { releaseId: integer("release_id").notNull(), style: text("style").notNull() },
  (table) => [
    uniqueIndex("release_styles_style_idx").on(table.style, table.releaseId),
    index("release_styles_release_idx").on(table.releaseId, table.style),
  ],
);

/** One row per format name (Vinyl, CD, File...) a release has. */
export const releaseFormats = sqliteTable(
  "release_formats",
  { releaseId: integer("release_id").notNull(), format: text("format").notNull() },
  (table) => [
    uniqueIndex("release_formats_format_idx").on(table.format, table.releaseId),
    index("release_formats_release_idx").on(table.releaseId, table.format),
  ],
);

/**
 * The Discogs response an enrichment fetched for a release, kept whole (minus `images`,
 * `master_url` and every `resource_url`) as JSON text, so a field can become a filter later
 * without refetching. One row per release, overwritten on each enrichment; a release with no row
 * has not been stored yet. Query it with `json_extract`.
 */
export const releaseRaw = sqliteTable("release_raw", {
  releaseId: integer("release_id").primaryKey(),
  body: text("body").notNull(),
  fetchedAt: integer("fetched_at", { mode: "timestamp" }).notNull(),
});

export const FILTER_OPTION_KINDS = ["genre", "style", "format", "country"] as const;
export type FilterOptionKind = (typeof FILTER_OPTION_KINDS)[number];

/**
 * The values the filter dialog offers for each category, most common first (`position`). Built
 * from the releases when the catalogue is imported, so the dialog needs no counts.
 */
export const filterOptions = sqliteTable(
  "filter_options",
  {
    kind: text("kind").$type<FilterOptionKind>().notNull(),
    value: text("value").notNull(),
    position: integer("position").notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.value] })],
);

export type SellerIndexStatus = "never" | "running" | "success" | "error";

/** A Discogs seller whose marketplace inventory was indexed. Shared by every collector. */
export const sellers = sqliteTable("sellers", {
  username: text("username").primaryKey(),
  lastIndexedAt: integer("last_indexed_at", { mode: "timestamp" }),
  lastIndexStatus: text("last_index_status").$type<SellerIndexStatus>().notNull(),
  currentRunId: text("current_run_id"),
  /** The collector who started the current run: their token and queue lane do the work. */
  runUid: text("run_uid"),
  sellerRating: real("seller_rating"),
  sellerNumRatings: integer("seller_num_ratings"),
  shipsFromCountry: text("ships_from_country"),
  avatarUrl: text("avatar_url"),
  /** Discogs' `pagination.items` for the seller's inventory, known once page 1 is fetched. */
  inventoryTotal: integer("inventory_total"),
  /** Inventory pages the current run will scan (capped at the Discogs 100-page limit per pass). */
  scanPagesTotal: integer("scan_pages_total"),
  scanPagesFetched: integer("scan_pages_fetched").notNull().default(0),
  /** Set when the scan phase ends and the release_detail jobs are queued. */
  scanCompletedAt: integer("scan_completed_at", { mode: "timestamp" }),
});

export type SellerInventoryStatus = "active" | "sold";

/** One row per release a seller lists (several copies of it are one row); Explore's `seller` filter reads it. */
export const sellerInventory = sqliteTable(
  "seller_inventory",
  {
    sellerUsername: text("seller_username").notNull(),
    releaseId: integer("release_id").notNull(),
    status: text("status").$type<SellerInventoryStatus>().notNull(),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
    soldAt: integer("sold_at", { mode: "timestamp" }),
  },
  (table) => [
    primaryKey({ columns: [table.sellerUsername, table.releaseId] }),
    index("seller_inventory_release_idx").on(table.releaseId),
  ],
);

export type ScanSort = "artist" | "listed" | "label" | "catno" | "item" | "price" | "audio";
export type ScanOrder = "asc" | "desc";
/**
 * `capped`: Discogs refused to paginate any further, so the pass ended cleanly.
 * `failed`: a page kept failing, so the pass was abandoned and the scan moved on.
 */
export type ScanPassStatus = "running" | "done" | "capped" | "failed";

/** One sorted walk over a seller's inventory within an indexing run, kept for diagnosing coverage. */
export const scanPasses = sqliteTable(
  "scan_passes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: text("run_id").notNull(),
    sellerUsername: text("seller_username").notNull(),
    sort: text("sort").$type<ScanSort>().notNull(),
    order: text("order").$type<ScanOrder>().notNull(),
    pagesPlanned: integer("pages_planned").notNull(),
    pagesFetched: integer("pages_fetched").notNull().default(0),
    /** Listings Discogs returned in this pass. */
    itemsSeen: integer("items_seen").notNull().default(0),
    /** Inventory links this pass was the first of the run to see. */
    itemsNew: integer("items_new").notNull().default(0),
    status: text("status").$type<ScanPassStatus>().notNull(),
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp" }),
  },
  (table) => [uniqueIndex("scan_passes_run_sort_order_idx").on(table.runId, table.sort, table.order)],
);

/**
 * The listings each pass of a run has read, so a pass can tell when it has met the walk it
 * complements and the run can tell it has read every listing. A listing is one copy of a release:
 * unlike `seller_inventory` this keeps several copies of the same release apart.
 */
export const scanListings = sqliteTable(
  "scan_listings",
  {
    runId: text("run_id").notNull(),
    sellerUsername: text("seller_username").notNull(),
    sort: text("sort").$type<ScanSort>().notNull(),
    order: text("order").$type<ScanOrder>().notNull(),
    listingId: integer("listing_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.sort, table.order, table.listingId] })],
);

export type QueueJobType =
  | "fade_lookup"
  | "release_detail"
  | "discogs_profile"
  | "discogs_sync"
  | "scrape_search"
  | "wantlist_remove"
  | "wantlist_add"
  | "inventory_page"
  | "seller_profile";
export type QueueJobStatus = "pending" | "processing" | "done" | "failed";

/** Resolves a fade against Discogs: a release fade finds its master, a master fade fetches its versions. */
export interface FadeLookupPayload {
  uid: string;
  kind: FadeKind;
  id: number;
}

/** Fetches one release from Discogs for its rating (enrichment, fader-ui#109). */
export interface ReleaseDetailPayload {
  uid: string;
  releaseId: number;
  /** An inline refresh: a Discogs 404 marks the release missing at once instead of after retries. */
  once?: boolean;
}

/** Fetches the collector's own Discogs profile for the home page: their collection and wantlist counts. */
export interface DiscogsProfilePayload {
  uid: string;
}

/** Syncs the collector's Discogs wantlist and collection: mirrors both lists, hides what is on them, fades the other versions. */
export interface DiscogsSyncPayload {
  uid: string;
}

/** Takes one release off the collector's Discogs wantlist, then off the mirror of it. */
export interface WantlistRemovePayload {
  uid: string;
  releaseId: number;
}

/** Adds one release to the collector's Discogs wantlist, then to the mirror of it: hidden at once, its master faded as a sync would. */
export interface WantlistAddPayload {
  uid: string;
  releaseId: number;
}

/** Searches Discogs for one unmatched scrape line and takes the first release it returns. */
export interface ScrapeSearchPayload {
  uid: string;
  scrapeId: number;
  position: number;
}

/** One page of a sorted walk over a seller's inventory; the handler queues the next page or the next pass. */
export interface InventoryPagePayload {
  uid: string;
  username: string;
  page: number;
  /** ISO timestamp of when this indexing run started, carried unchanged through every chained page: the sold-diff cutoff. */
  runStartedAt: string;
  /** Sort of the pass this page belongs to; the first pass is `artist` ascending. */
  sort?: ScanSort;
  order?: ScanOrder;
}

/** Checks a typed username against Discogs; on success the handler creates the Seller and starts its run. */
export interface SellerProfilePayload {
  uid: string;
  username: string;
}

export interface QueueJobPayloadMap {
  inventory_page: InventoryPagePayload;
  seller_profile: SellerProfilePayload;
  fade_lookup: FadeLookupPayload;
  release_detail: ReleaseDetailPayload;
  discogs_profile: DiscogsProfilePayload;
  discogs_sync: DiscogsSyncPayload;
  scrape_search: ScrapeSearchPayload;
  wantlist_remove: WantlistRemovePayload;
  wantlist_add: WantlistAddPayload;
}

export const discogsQueueJobs = sqliteTable("discogs_queue_jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** The collector whose Discogs token the job uses; each collector has their own lane (`payload.uid`). */
  uid: text("uid").notNull().default(""),
  runId: text("run_id").notNull(),
  type: text("type").$type<QueueJobType>().notNull(),
  payload: text("payload", { mode: "json" })
    .$type<
      | FadeLookupPayload
      | ReleaseDetailPayload
      | DiscogsProfilePayload
      | DiscogsSyncPayload
      | ScrapeSearchPayload
      | InventoryPagePayload
      | SellerProfilePayload
    >()
    .notNull(),
  status: text("status").$type<QueueJobStatus>().notNull().default("pending"),
  priority: integer("priority").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  errorMessage: text("error_message"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
}, (table) => [
  // Serves the claim of a lane's next job, in the order it is taken.
  index("discogs_queue_jobs_claim_idx").on(table.uid, table.status, sql`${table.priority} DESC`, table.id),
  // Serves a run's progress and its "anything left?" checks.
  index("discogs_queue_jobs_run_idx").on(table.runId, table.status),
]);

export type FadeKind = "master" | "release";

export const THEMES = ["light", "dark"] as const;
export type Theme = (typeof THEMES)[number];
export const DEFAULT_THEME: Theme = "dark";
/** Releases with more haves than this are not rare: the rarity sort ranks them last. */
export const DEFAULT_RARITY_HAVE_MAX = 1000;

/** A user's settings, one row per user once they change any; a missing row means the defaults. */
export const userSettings = sqliteTable("user_settings", {
  uid: text("uid").primaryKey(),
  theme: text("theme").$type<Theme>().notNull().default(DEFAULT_THEME),
  rarityHaveMax: integer("rarity_have_max").notNull().default(DEFAULT_RARITY_HAVE_MAX),
  /**
   * The Explore query the user last browsed (without `?`, page, open release or Shuffle start),
   * where `/explore` with no params takes them back to; empty for every release.
   */
  lastSelection: text("last_selection").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/**
 * A filter a collector saved on Explore: `query` is the Explore URL query without `page` (sort
 * kept), so applying it is navigating to `/explore?<query>`. One row per collector and query.
 */
export const savedFilters = sqliteTable(
  "saved_filters",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    uid: text("uid").notNull(),
    name: text("name").notNull(),
    query: text("query").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("saved_filters_uid_query_idx").on(table.uid, table.query)],
);

/**
 * A collector's Discogs personal access token, encrypted (`util/token-crypto.ts`). Write-only:
 * no endpoint returns it. `username` is who Discogs said it belongs to when it was saved.
 */
export const discogsTokens = sqliteTable("discogs_tokens", {
  uid: text("uid").primaryKey(),
  tokenEncrypted: text("token_encrypted").notNull(),
  username: text("username").notNull(),
  /** The marketplace currency of the Discogs account (`curr_abbr`), read by a release fetch and read again once a day; null until then and after a new token is saved. */
  currency: text("currency"),
  /** When `currency` was last read from Discogs; null while it is not known. */
  currencyCheckedAt: integer("currency_checked_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/**
 * What the collector's Discogs profile looked like when last fetched, for the home page. One row
 * per user, written only when every value was fetched, and dropped with the token it came from.
 * A sync (`discogs_sync`) rewrites the counts from the mirrored lists and sets `lastSyncedAt`,
 * which stays null until the first sync completes (the first Refresh asks for confirmation).
 */
export const discogsProfiles = sqliteTable("discogs_profiles", {
  uid: text("uid").primaryKey(),
  username: text("username").notNull(),
  collectionCount: integer("collection_count").notNull(),
  wantlistCount: integer("wantlist_count").notNull(),
  fetchedAt: integer("fetched_at", { mode: "timestamp" }).notNull(),
  lastSyncedAt: integer("last_synced_at", { mode: "timestamp" }),
});

/**
 * The releases in a collector's Discogs collection, as the last sync saw them: one row per release
 * (instances and folders are ignored). Private to the collector. The release id need not be in
 * `releases`, and `master_id` is null for a release without a master.
 */
export const collectionItems = sqliteTable(
  "collection_items",
  {
    uid: text("uid").notNull(),
    releaseId: integer("release_id").notNull(),
    masterId: integer("master_id"),
    title: text("title").notNull(),
    artists: text("artists", { mode: "json" }).$type<ReleaseArtistStub[]>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.uid, table.releaseId] })],
);

/** The releases on a collector's Discogs wantlist, as the last sync saw them: like `collection_items`, plus when each was added. */
export const wantlistItems = sqliteTable(
  "wantlist_items",
  {
    uid: text("uid").notNull(),
    releaseId: integer("release_id").notNull(),
    masterId: integer("master_id"),
    title: text("title").notNull(),
    artists: text("artists", { mode: "json" }).$type<ReleaseArtistStub[]>().notNull(),
    addedAt: integer("added_at", { mode: "timestamp" }),
  },
  (table) => [primaryKey({ columns: [table.uid, table.releaseId] })],
);

/**
 * A collector's Fader-only folder for grouping wantlist items; never sent to Discogs. Names are
 * unique per collector ignoring case (`wantlist_folders_uid_name_idx`).
 */
export const wantlistFolders = sqliteTable(
  "wantlist_folders",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    uid: text("uid").notNull(),
    name: text("name").notNull(),
  },
  (table) => [uniqueIndex("wantlist_folders_uid_name_idx").on(table.uid, sql`lower(${table.name})`)],
);

/** Which folder a wantlist release is in: at most one per release. Rows go when the release leaves the wantlist. */
export const wantlistFolderItems = sqliteTable(
  "wantlist_folder_items",
  {
    uid: text("uid").notNull(),
    releaseId: integer("release_id").notNull(),
    folderId: integer("folder_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.uid, table.releaseId] }),
    index("wantlist_folder_items_folder_idx").on(table.folderId),
  ],
);

/**
 * The releases a collector already has or wants (Hidden). Written by the Discogs sync and, later,
 * by the other imports. It is never a fade, and a fade is never hidden. Private to the collector.
 */
export const hiddenReleases = sqliteTable(
  "hidden_releases",
  { uid: text("uid").notNull(), releaseId: integer("release_id").notNull() },
  (table) => [primaryKey({ columns: [table.uid, table.releaseId] })],
);

/** What a user faded: a master (hides every version under it) or a release without a master. */
export const fades = sqliteTable(
  "fades",
  {
    uid: text("uid").notNull(),
    kind: text("kind").$type<FadeKind>().notNull(),
    id: integer("id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    lookupStatus: text("lookup_status").$type<FadeLookupStatus>().notNull().default("done"),
    /** What Discogs called it, kept from the lookup so an unindexed fade can still be shown. */
    title: text("title"),
    artists: text("artists", { mode: "json" }).$type<ReleaseArtistStub[]>(),
  },
  (table) => [primaryKey({ columns: [table.uid, table.kind, table.id] })],
);

/**
 * A collector's Pass on a release: moved on in Explore without fading it. Exact-release, in every
 * selection; it keeps the release out of decks except the Revisit deck (`passed=only`). A fade, a
 * blind buy or a wantlist add on the release ends it. fader-ui#167.
 */
export const passes = sqliteTable(
  "passes",
  {
    uid: text("uid").notNull(),
    releaseId: integer("release_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.uid, table.releaseId] })],
);

/** A collector's Blind buy mark: no recorded media of the release can be found online. Exact-release; keeps it out of decks. fader-ui#167. */
export const blindBuys = sqliteTable(
  "blind_buys",
  {
    uid: text("uid").notNull(),
    releaseId: integer("release_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.uid, table.releaseId] })],
);

/**
 * The release cards a collector was shown, one row per release (showing it again moves
 * `viewed_at`). The decision on it is not stored here: History reads it from the fades, the
 * wantlist, blind buys and passes, so a change made anywhere shows. Rows with no decision are
 * pruned 30 days after their view. fader-ui#167, fader-ui `docs/adr/0006-decisions-and-history.md`.
 */
export const history = sqliteTable(
  "history",
  {
    uid: text("uid").notNull(),
    releaseId: integer("release_id").notNull(),
    viewedAt: integer("viewed_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.uid, table.releaseId] }),
    index("history_uid_viewed_idx").on(table.uid, table.viewedAt, table.releaseId),
  ],
);

/**
 * Where a fade stands with Discogs: `pending` until its master and versions are known, `done`
 * once they are, `failed` when Discogs can't resolve it (the fade stays; fading again retries).
 */
export type FadeLookupStatus = "pending" | "done" | "failed";

/** The release ids under a master, as Discogs lists them. Shared by every collector. */
export const masterVersions = sqliteTable(
  "master_versions",
  {
    masterId: integer("master_id").notNull(),
    releaseId: integer("release_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.masterId, table.releaseId] }),
    index("master_versions_release_idx").on(table.releaseId),
  ],
);

export type EnrichmentRunStatus = "running" | "done" | "cancelled" | "failed";

/**
 * A collector's enrichment run (fader-ui#109): the releases an Explore filter shows, fetched from
 * Discogs for their rating. The run id is the queue `run_id` of its jobs, whose states give the
 * progress. Only the latest run per collector is kept. `total` is the jobs queued, `skipped` the
 * matching releases left alone (already enriched, or already queued by another run).
 */
export const enrichmentRuns = sqliteTable("enrichment_runs", {
  id: text("id").primaryKey(),
  uid: text("uid").notNull(),
  /** The Explore query the run was started from, without `page`. */
  query: text("query").notNull(),
  fresh: integer("fresh", { mode: "boolean" }).notNull(),
  status: text("status").$type<EnrichmentRunStatus>().notNull(),
  total: integer("total").notNull(),
  skipped: integer("skipped").notNull(),
  errorMessage: text("error_message"),
  startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
  finishedAt: integer("finished_at", { mode: "timestamp" }),
});

/** The releases a run found Discogs no longer has. */
export const enrichmentNotFound = sqliteTable(
  "enrichment_not_found",
  { runId: text("run_id").notNull(), releaseId: integer("release_id").notNull() },
  (table) => [primaryKey({ columns: [table.runId, table.releaseId] })],
);

/**
 * A list of `Artist - Title` lines a collector uploaded (a shop's stock, say), matched against the
 * catalogue. The name is the collector's own and unique among theirs; Explore filters by the id.
 */
export const scrapes = sqliteTable(
  "scrapes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    uid: text("uid").notNull(),
    name: text("name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("scrapes_uid_name_idx").on(table.uid, table.name)],
);

/** The releases a scrape's lines matched; a line that fits several pressings has a row for each. */
export const scrapeReleases = sqliteTable(
  "scrape_releases",
  {
    scrapeId: integer("scrape_id").notNull(),
    releaseId: integer("release_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scrapeId, table.releaseId] }),
    index("scrape_releases_release_idx").on(table.releaseId),
  ],
);

/** The lines of a scrape that matched no release, as uploaded and in file order. */
export const scrapeUnmatched = sqliteTable(
  "scrape_unmatched",
  {
    scrapeId: integer("scrape_id").notNull(),
    position: integer("position").notNull(),
    line: text("line").notNull(),
  },
  (table) => [primaryKey({ columns: [table.scrapeId, table.position] })],
);

/**
 * Where a Discogs search for a scrape line stands: `queued` until the search ran, `fetching` while
 * the release it found is fetched into the catalogue, `matched` once the line is linked,
 * `no_result` when Discogs found nothing, `failed` when the search or fetch could not finish, and
 * `rejected` when the collector unlinked the match (it is not searched again).
 */
export type ScrapeSearchStatus = "queued" | "fetching" | "matched" | "no_result" | "failed" | "rejected";

/**
 * One row per scrape line that was searched on Discogs. A `matched` line is linked to the first
 * release Discogs returned and stays `committed = false` (shown with a marker) until the collector
 * confirms it. `added_release` says this match put the release in the scrape, so unlinking it
 * takes the release out again; a release a line matched in the catalogue already stays.
 */
export const scrapeSearchMatches = sqliteTable(
  "scrape_search_matches",
  {
    scrapeId: integer("scrape_id").notNull(),
    position: integer("position").notNull(),
    line: text("line").notNull(),
    /** The line as sent to Discogs, after sanitising. */
    query: text("query").notNull(),
    status: text("status").$type<ScrapeSearchStatus>().notNull(),
    releaseId: integer("release_id"),
    committed: integer("committed", { mode: "boolean" }).notNull().default(false),
    addedRelease: integer("added_release", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.scrapeId, table.position] }),
    index("scrape_search_matches_query_idx").on(table.query),
  ],
);

/** A track of a release found on a digital store. */
export interface DigitalMatchTrack {
  /** The Discogs position of the track ("A1"). */
  position: string;
  title: string;
  url: string;
}

/**
 * What checking a release against a digital store found (fader-ui#160): `album` (`url` is the
 * album), `tracks` (`tracks` holds the ones found) or `none`, kept so a rescan can skip it. Shared
 * by every collector, like the release itself; one row per release and store, overwritten by a
 * recheck.
 */
export const digitalMatches = sqliteTable(
  "digital_matches",
  {
    releaseId: integer("release_id").notNull(),
    store: text("store").notNull(),
    status: text("status", { enum: ["album", "tracks", "none"] }).notNull(),
    url: text("url"),
    tracks: text("tracks", { mode: "json" }).$type<DigitalMatchTrack[]>().notNull().default([]),
    /** How many of the release's tracks were searched, for `tracks` and `none`; null for `album`. */
    trackCount: integer("track_count"),
    checkedAt: integer("checked_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.releaseId, table.store] })],
);

export type DigitalScanStatus = "running" | "paused" | "needs-session" | "done" | "cancelled" | "failed";

/**
 * A collector's scan of their wantlist against a digital store (fader-ui#161), one request at a
 * time on the store's lane. Only the latest scan per collector and store is kept. What is left to
 * check is not stored: it is the wantlist items with a release stored and no match since the scan
 * began (for a recheck) or at all, minus `failedReleaseIds`, so a scan stopped for a fresh session
 * resumes without repeating finished items. `total` is the items the scan set out to check,
 * `skipped` the Unmatched ones it left alone. `requestsPlanned` is the most requests the items
 * could take and `plannedDone` the same for those settled, which an estimate of the requests left
 * scales by how many the settled ones really took (`requestsDone`).
 */
export const digitalScans = sqliteTable(
  "digital_scans",
  {
    uid: text("uid").notNull(),
    store: text("store").notNull(),
    recheck: integer("recheck", { mode: "boolean" }).notNull(),
    status: text("status").$type<DigitalScanStatus>().notNull(),
    total: integer("total").notNull(),
    skipped: integer("skipped").notNull(),
    albumCount: integer("album_count").notNull().default(0),
    tracksCount: integer("tracks_count").notNull().default(0),
    noneCount: integer("none_count").notNull().default(0),
    failedReleaseIds: text("failed_release_ids", { mode: "json" }).$type<number[]>().notNull().default([]),
    requestsDone: integer("requests_done").notNull().default(0),
    requestsPlanned: integer("requests_planned").notNull(),
    plannedDone: integer("planned_done").notNull().default(0),
    /** The release being checked; null between items and once the scan has ended. */
    currentReleaseId: integer("current_release_id"),
    /** While `paused`: when the store is tried again. */
    pausedUntil: integer("paused_until", { mode: "timestamp" }),
    errorMessage: text("error_message"),
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
  },
  (table) => [primaryKey({ columns: [table.uid, table.store] })],
);
