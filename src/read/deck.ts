import { and, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client";
import { isNotBlindBuyFor, isNotPassedFor, isPassedFor, passedIdsOf } from "../db/decisions";
import { isNotFadedFor } from "../db/fades";
import { isNotHiddenFor } from "../db/hidden";
import { isNotMissing } from "../db/missing";
import { releaseFormats, releaseGenres, releases, releaseStyles, scrapeReleases, scrapes } from "../db/schema";
import type { ReleaseCountDto, ReleaseDeckDto } from "../dto/release-deck.dto";
import { mapReleaseRowToDto } from "../dto/mappers";
import { parseCommaSeparated, parseReleaseQuery } from "../routes/release-query";

/**
 * Explore's deck (fader-ui docs/adr/0005-explore-is-a-deck.md): the releases of a selection, in a
 * triage order, read a batch at a time after a keyset cursor. No OFFSET and no count: each order
 * is a list of segments, and each segment is walked along an index from where the last batch
 * stopped, so a batch costs the same deep in the deck as at its front.
 */

export const DECK_SORTS = ["shuffle", "-versions", "-rarity", "-rating", "-year", "year"] as const;
export type DeckSort = (typeof DECK_SORTS)[number];

export const DECK_LIMIT_DEFAULT = 20;
export const DECK_LIMIT_MAX = 100;
/** Shuffle keys run from 0 to 2^32 - 1 (see `releases.shuffleKey`). */
export const SHUFFLE_RING = 2 ** 32;

/** The params the deck reads itself; the rest are the filters `parseReleaseQuery` knows. */
const DECK_PARAMS = ["sort", "start", "cursor", "limit", "page", "pageSize", "passed"];

/** One sort key of a segment; never null inside its segment. The last key of a segment is the release id. */
interface Key {
  expr: SQL;
  desc: boolean;
}

/** A run of the deck that one index serves in order: the releases matching `where`, sorted by `keys`. */
interface Segment {
  /** The range of the index the segment walks. */
  where: SQL[];
  /** Conditions the index cannot answer, tested on each row like the filters (so a window stays index-only). */
  filter?: SQL[];
  keys: Key[];
}

const key = (expr: SQL, isDesc = false): Key => ({ expr, desc: isDesc });
const id = (isDesc = false) => key(sql`${releases.id}`, isDesc);

/** Releases with no value for the sort key come last, by id (the primary key, so a plain rowid walk). */
const tail = (where: SQL): Segment => ({ where: [where], keys: [id()] });

function segmentsFor(sort: DeckSort, start: number, rarityHaveMax: number): Segment[] {
  switch (sort) {
    case "shuffle": {
      // The ring from the start to its end, then from its beginning back up to the start.
      const shuffleKey = key(sql`${releases.shuffleKey}`);
      return [
        { where: [sql`${releases.shuffleKey} >= ${start}`], keys: [shuffleKey, id()] },
        { where: [sql`${releases.shuffleKey} < ${start}`], keys: [shuffleKey, id()] },
      ];
    }
    case "-versions":
      return [{ where: [], keys: [key(sql`${releases.versionCount}`, true), id()] }];
    case "-year":
      // Both keys descending, so `releases_year_idx` is walked backwards.
      return [
        { where: [sql`${releases.year} IS NOT NULL`], keys: [key(sql`${releases.year}`, true), id(true)] },
        tail(sql`${releases.year} IS NULL`),
      ];
    case "year":
      return [{ where: [sql`${releases.year} IS NOT NULL`], keys: [key(sql`${releases.year}`), id()] }, tail(sql`${releases.year} IS NULL`)];
    case "-rating":
      return [
        {
          where: [sql`${releases.ratingAverage} IS NOT NULL`],
          keys: [key(sql`${releases.ratingAverage}`, true), id(true)],
        },
        tail(sql`${releases.ratingAverage} IS NULL`),
      ];
    case "-rarity": {
      // Wants per have, the expression `releases_deck_rarity_idx` stores; ties go to the more wanted.
      // Releases without haves and wants, or with more haves than the collector's ceiling, are unranked.
      const ranked = sql`(${releases.haveCount} IS NOT NULL AND ${releases.wantCount} IS NOT NULL AND ${releases.haveCount} <= ${rarityHaveMax})`;
      return [
        {
          // The unary + keeps the ceiling off releases_have_count_idx, which the planner would otherwise
          // prefer, sorting a million rows; the partial index implies the other two terms.
          where: [sql`${releases.haveCount} IS NOT NULL`, sql`${releases.wantCount} IS NOT NULL`],
          filter: [sql`+${releases.haveCount} <= ${rarityHaveMax}`],
          keys: [
            key(sql`(${releases.wantCount} * 1.0 / MAX(${releases.haveCount}, 1))`, true),
            key(sql`${releases.wantCount}`, true),
            id(true),
          ],
        },
        tail(sql`NOT ${ranked}`),
      ];
    }
  }
}

/** With obtainable first, the order repeats once per obtainability level, the likeliest first. */
function withObtainability(segments: Segment[]): Segment[] {
  return [0, 1, 2].flatMap((level) =>
    segments.map((segment) => ({ ...segment, filter: [sql`${releases.obtainability} = ${level}`, ...(segment.filter ?? [])] })),
  );
}

/** Where a batch stopped: the segment and the sort-key values of its last release. */
interface Cursor {
  /** The order it belongs to; a cursor from another order (or shuffle start) is refused. */
  order: string;
  /** The Shuffle start, so a request with the cursor need not repeat it; null for the other sorts. */
  start: number | null;
  segment: number;
  values: KeyValues;
  /** The selection proved narrow, so the next batch goes straight to its filters (see `readSegment`). */
  narrow: boolean;
}

type KeyValues = (number | string)[];

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(text: string): Cursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Partial<Cursor>;
    if (
      typeof parsed.order !== "string" ||
      !(parsed.start === null || Number.isInteger(parsed.start)) ||
      !Number.isInteger(parsed.segment) ||
      !Array.isArray(parsed.values) ||
      !parsed.values.every((v) => typeof v === "number" || typeof v === "string")
    ) {
      return null;
    }
    return { ...(parsed as Cursor), narrow: parsed.narrow === true };
  } catch {
    return null;
  }
}

/**
 * How many releases of the sort index a batch reads past its cursor before it gives up on the
 * index walk. A selection that fills a batch within it is broad enough to walk; one that doesn't
 * is narrow, and is read led by its filters instead.
 */
export const DECK_WINDOW = 5000;

/** A narrow selection's lead: a list of release ids an index gives, which the deck can start from. */
interface Driver {
  ids: SQL;
}

/** The filters an index can list releases for, each as a lead for a narrow selection. */
function driversOf(query: Record<string, unknown>, uid: string): Driver[] {
  const drivers: Driver[] = [];
  const values = (name: string) => parseCommaSeparated(query[name]);
  const list = (items: string[]) => sql.join(items.map((v) => sql`${v}`), sql`, `);
  // Included genres and styles lead only alone: with include combinations they become an OR of them.
  if (values("genre").length > 0 && query.genreCombo === undefined) {
    drivers.push({ ids: sql`SELECT ${releaseGenres.releaseId} FROM ${releaseGenres} WHERE ${releaseGenres.genre} IN (${list(values("genre"))})` });
  }
  if (values("style").length > 0 && query.styleCombo === undefined) {
    drivers.push({ ids: sql`SELECT ${releaseStyles.releaseId} FROM ${releaseStyles} WHERE ${releaseStyles.style} IN (${list(values("style"))})` });
  }
  if (values("format").length > 0) {
    drivers.push({ ids: sql`SELECT ${releaseFormats.releaseId} FROM ${releaseFormats} WHERE ${releaseFormats.format} IN (${list(values("format"))})` });
  }
  if (values("country").length > 0) {
    // Its own name for the table, so it reads releases_country_idx and is not taken for the outer row.
    const byCountry = sql.identifier("by_country");
    drivers.push({ ids: sql`SELECT ${byCountry}.id FROM ${releases} AS ${byCountry} WHERE ${byCountry}.country IN (${list(values("country"))})` });
  }
  const scrape = Number(query.scrape);
  if (query.scrape !== undefined && Number.isInteger(scrape)) {
    drivers.push({
      ids: sql`SELECT ${scrapeReleases.releaseId} FROM ${scrapeReleases} JOIN ${scrapes} ON ${scrapes.id} = ${scrapeReleases.scrapeId} WHERE ${scrapeReleases.scrapeId} = ${scrape} AND ${scrapes.uid} = ${uid}`,
    });
  }
  return drivers;
}

const isIn = (driver: Driver) => sql`${releases.id} IN (${driver.ids})`;

/** How the batch reads: the selection's conditions, its lead, and whether it proved narrow. */
interface ReadState {
  where: SQL[];
  /** The selection's smallest lead; null when no filter can lead. */
  lead: Driver | null;
  narrow: boolean;
  /** `DECK_WINDOW`, smaller in tests. */
  window: number;
}

/**
 * Up to `limit` releases of one segment, after `after` (its keys' values) when given, as their
 * key values. A broad selection walks the segment's index and tests each release; a narrow one
 * would walk most of the index for a batch, so once a window of `DECK_WINDOW` releases yields
 * too few, the rest is read led by the selection's smallest filter (`lead`), which the planner
 * starts from, and sorted. Only the one: the planner would build every other lead into a
 * temporary table first, millions of ids for Vinyl. Without a lead the walk goes on unbounded.
 */
function readSegment(db: Db, state: ReadState, segment: Segment, after: KeyValues | null, limit: number): KeyValues[] {
  const { keys } = segment;
  const keySelect = sql.join(
    keys.map((k, i) => sql`${k.expr} AS ${sql.identifier(`k${i}`)}`),
    sql`, `,
  );
  const keyNames = sql.join(
    keys.map((_, i) => sql.identifier(`k${i}`)),
    sql`, `,
  );
  const orderBy = sql.join(
    keys.map((k) => sql`${k.expr} ${k.desc ? sql`DESC` : sql`ASC`}`),
    sql`, `,
  );
  const valuesOf = (rows: Record<string, number | string>[]) => rows.map((row) => keys.map((_, i) => row[`k${i}`]!));
  const all = (query: SQL) => valuesOf(db.all<Record<string, number | string>>(query));
  const conditions = (conds: SQL[]) => (conds.length > 0 ? and(...conds)! : sql`1`);
  const tested = [...state.where, ...(segment.filter ?? [])];

  const walk = (range: SQL[], n: number) =>
    all(sql`SELECT ${keySelect} FROM ${releases} WHERE ${conditions([...tested, ...range])} ORDER BY ${orderBy} LIMIT ${n}`);
  // The window is a subquery the planner runs as a co-routine, so a broad selection stops reading
  // it as soon as the batch is full. It takes the table's name, so the filters' columns resolve.
  const windowed = (range: SQL[], n: number) =>
    all(
      sql`SELECT ${keyNames} FROM (SELECT *, ${keySelect} FROM ${releases} WHERE ${conditions(range)} ORDER BY ${orderBy} LIMIT ${state.window}) AS ${releases} WHERE ${conditions(tested)} LIMIT ${n}`,
    );
  const edgeOfWindow = (range: SQL[]) =>
    all(sql`SELECT ${keySelect} FROM ${releases} WHERE ${conditions(range)} ORDER BY ${orderBy} LIMIT 1 OFFSET ${state.window - 1}`)[0];
  const led = (lead: Driver, range: SQL[], n: number) =>
    all(
      sql`SELECT ${keySelect} FROM ${releases} WHERE ${conditions([...tested, isIn(lead), ...range])} ORDER BY ${orderBy} LIMIT ${n}`,
    );

  // "After (a, b, c)" split into ranges an index can walk one by one, in deck order:
  // a = A, b = B, c past C; then a = A, b past B; then a past A.
  const ranges: SQL[][] = after
    ? keys
        .map((_, j) => [
          ...segment.where,
          ...keys.slice(0, j).map((k, i) => sql`${k.expr} = ${after[i]}`),
          keys[j]!.desc ? sql`${keys[j]!.expr} < ${after[j]}` : sql`${keys[j]!.expr} > ${after[j]}`,
        ])
        .reverse()
    : [segment.where];

  const read: KeyValues[] = [];
  for (const range of ranges) {
    const n = limit - read.length;
    if (n <= 0) break;
    const { lead } = state;
    if (!lead) {
      read.push(...walk(range, n));
      continue;
    }
    if (state.narrow) {
      read.push(...led(lead, range, n));
      continue;
    }
    const found = windowed(range, n);
    read.push(...found);
    if (found.length === n) break;
    const edge = edgeOfWindow(range);
    // Fewer releases in the range than the window: every one was tested.
    if (!edge) continue;
    // The window ended inside the range: the selection is narrow. Everything up to the window's
    // edge was tested, so the rest of the segment is read from there, led by the filters.
    state.narrow = true;
    read.push(...readSegment(db, state, segment, edge, limit - read.length));
    break;
  }
  return read;
}

interface ParsedDeckQuery {
  sort: DeckSort;
  start: number | null;
  obtainableFirst: boolean;
  /** The Revisit deck (`passed=only`): only passed releases. */
  revisit: boolean;
  /** Every condition on `releases`: the collector's exclusions and the selection's filters. */
  where: SQL[];
  drivers: Driver[];
}

/** The selection's conditions, shared by the deck and its count. */
function parseSelection(
  query: Record<string, unknown>,
  uid: string,
  rarityHaveMax: number,
): { where: SQL[]; drivers: Driver[]; obtainableFirst: boolean; revisit: boolean } | { error: string } {
  if (query.passed !== undefined && query.passed !== "only") return { error: "passed must be only" };
  // The Revisit deck: the passed releases of the selection, led by the collector's passes.
  const revisit = query.passed === "only";
  const filterQuery = Object.fromEntries(Object.entries(query).filter(([name]) => !DECK_PARAMS.includes(name)));
  const parsed = parseReleaseQuery({ query: filterQuery as never }, rarityHaveMax, uid);
  if ("error" in parsed) return parsed;
  const { filters, combinations } = parsed.query;
  return {
    where: [
      isNotMissing,
      isNotFadedFor(uid),
      isNotHiddenFor(uid),
      isNotBlindBuyFor(uid),
      revisit ? isPassedFor(uid) : isNotPassedFor(uid),
      ...filters,
      ...(combinations ? [combinations] : []),
    ],
    drivers: [...driversOf(filterQuery, uid), ...(revisit ? [{ ids: passedIdsOf(uid) }] : [])],
    obtainableFirst: query.obtainableFirst === "true",
    revisit,
  };
}

function parseDeckQuery(
  query: Record<string, unknown>,
  uid: string,
  rarityHaveMax: number,
  /** The start a cursor was read from, used when the request gives none. */
  cursorStart: number | null,
): { query: ParsedDeckQuery } | { error: string } {
  const sort = (query.sort ?? "shuffle") as DeckSort;
  if (!DECK_SORTS.includes(sort)) return { error: `sort must be one of ${DECK_SORTS.join(", ")}` };

  let start: number | null = null;
  if (sort === "shuffle") {
    if (query.start === undefined) {
      start = cursorStart ?? Math.floor(Math.random() * SHUFFLE_RING);
    } else {
      start = Number(query.start);
      if (!Number.isInteger(start) || start < 0 || start >= SHUFFLE_RING) {
        return { error: `start must be an integer from 0 to ${SHUFFLE_RING - 1}` };
      }
    }
  }

  const selection = parseSelection(query, uid, rarityHaveMax);
  if ("error" in selection) return selection;
  return { query: { sort, start, ...selection } };
}

export type ReleaseDeckResult = { error: string } | { deck: ReleaseDeckDto };

/** One batch of the deck: `GET /releases/deck`. */
export function readDeck(
  db: Db,
  query: Record<string, unknown>,
  uid: string,
  rarityHaveMax: number,
  /** For tests: a smaller window, or no leads (a plain index walk). */
  options: { window?: number; leads?: boolean } = {},
): ReleaseDeckResult {
  const limit = Number(query.limit ?? DECK_LIMIT_DEFAULT);
  if (!Number.isInteger(limit) || limit < 1 || limit > DECK_LIMIT_MAX) {
    return { error: `limit must be an integer from 1 to ${DECK_LIMIT_MAX}` };
  }
  let cursor: Cursor | null = null;
  if (query.cursor !== undefined) {
    cursor = typeof query.cursor === "string" ? decodeCursor(query.cursor) : null;
    if (!cursor) return { error: "cursor is not valid" };
  }
  const parsed = parseDeckQuery(query, uid, rarityHaveMax, cursor?.start ?? null);
  if ("error" in parsed) return parsed;
  const { sort, start, obtainableFirst, where } = parsed.query;
  const drivers = options.leads === false ? [] : parsed.query.drivers;
  const window = options.window ?? DECK_WINDOW;

  const sorted = segmentsFor(sort, start ?? 0, rarityHaveMax);
  const segments = obtainableFirst ? withObtainability(sorted) : sorted;
  // A cursor only makes sense for the order it was read in; the filters may change under it.
  const order = `${sort}|${start ?? ""}|${obtainableFirst ? "obtainable" : ""}${parsed.query.revisit ? "|passed" : ""}`;

  let from = { segment: 0, values: null as KeyValues | null };
  if (cursor) {
    if (cursor.segment < 0 || cursor.segment >= segments.length || cursor.values.length !== segments[cursor.segment]!.keys.length) {
      return { error: "cursor is not valid" };
    }
    if (cursor.order !== order) return { error: "cursor belongs to another sort; start the deck again without it" };
    from = { segment: cursor.segment, values: cursor.values };
  }

  // A cursor's narrowness holds only while the selection has a lead: without one the index is
  // walked whatever the cursor says.
  const lead = smallestLead(db, drivers, DECK_LEAD_SIZE_CAP);
  // A lead no bigger than a window costs less to follow than the window would to walk.
  const narrow = lead !== null && ((cursor?.narrow ?? false) || lead.size <= window);
  const state: ReadState = { where, lead: lead?.driver ?? null, narrow, window };
  const found: KeyValues[] = [];
  let last: { segment: number; values: KeyValues } | null = null;
  for (let s = from.segment; s < segments.length && found.length < limit; s++) {
    const read = readSegment(db, state, segments[s]!, s === from.segment ? from.values : null, limit - found.length);
    found.push(...read);
    if (read.length > 0) last = { segment: s, values: read[read.length - 1]! };
  }

  // The release id is every segment's last key.
  const ids = found.map((values) => Number(values[values.length - 1]));
  const rows = ids.length > 0 ? db.select().from(releases).where(inArray(releases.id, ids)).all() : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const items = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [mapReleaseRowToDto(row)] : [];
  });

  const nextCursor =
    found.length === limit && last ? encodeCursor({ order, start, segment: last.segment, values: last.values, narrow: state.narrow }) : null;
  return { deck: { items, nextCursor, start } };
}

/** Leads are sized up to this many releases: enough to tell the small ones apart, cheap from their indexes. */
const DECK_LEAD_SIZE_CAP = 100_000;

/** The lead listing the fewest releases, with how many (counted from its index, up to `cap` + 1). */
function smallestLead(db: Db, drivers: Driver[], cap: number): { driver: Driver; size: number } | null {
  const sized = drivers.map((driver) => ({
    driver,
    size: db.all<{ n: number }>(sql`SELECT count(*) AS n FROM (${driver.ids} LIMIT ${cap + 1})`)[0]!.n,
  }));
  return sized.sort((a, b) => a.size - b.size)[0] ?? null;
}

/** Past this many releases, a lead costs more to follow (a lookup each) than scanning the table. */
const COUNT_LEAD_MAX = 500_000;

export type ReleaseCountResult = { error: string } | { count: ReleaseCountDto };

/**
 * How many releases the deck holds: `GET /releases/count`. A full count, so it runs beside the
 * first batch. Led by the selection's smallest filter when that is small enough to beat a scan.
 */
export function countDeck(db: Db, query: Record<string, unknown>, uid: string, rarityHaveMax: number): ReleaseCountResult {
  const selection = parseSelection(query, uid, rarityHaveMax);
  if ("error" in selection) return selection;
  const lead = smallestLead(db, selection.drivers, COUNT_LEAD_MAX);
  const where = lead && lead.size <= COUNT_LEAD_MAX ? [...selection.where, isIn(lead.driver)] : selection.where;
  const total = db
    .select({ total: sql<number>`count(*)` })
    .from(releases)
    .where(and(...where))
    .all()[0]!.total;
  return { count: { total } };
}
