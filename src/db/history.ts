import { and, desc, eq, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import type { HistoryDecision, HistoryPageDto } from "../dto/history.dto";
import { mapReleaseRowToDto } from "../dto/mappers";
import { logger } from "../util/logger";
import type { Db } from "./client";
import { blindBuys, fades, history, passes, releases, wantlistItems } from "./schema";

/**
 * History (fader-ui docs/adr/0006-decisions-and-history.md): the release cards a collector was
 * shown. A row stores only the view; the decision is read from where each decision lives, so an
 * unfade from the extension or a wantlist removal shows here at once.
 */

export const HISTORY_FILTERS = ["all", "faded", "wantlist", "blind_buy", "passed", "viewed"] as const;
export type HistoryFilter = (typeof HISTORY_FILTERS)[number];

export const HISTORY_LIMIT_DEFAULT = 50;
export const HISTORY_LIMIT_MAX = 100;
/** Viewed-only rows are pruned this long after their view; rows with a decision are kept. */
export const HISTORY_VIEWED_RETENTION_DAYS = 30;

/** The release a history row is about, and its master: from a join, or looked up for a bare row. */
interface Subject {
  releaseId: SQL;
  masterId: SQL;
}

const joined: Subject = { releaseId: sql`${releases.id}`, masterId: sql`${releases.masterId}` };
const bare: Subject = {
  releaseId: sql`${history.releaseId}`,
  masterId: sql`(SELECT ${releases.masterId} FROM ${releases} WHERE ${releases.id} = ${history.releaseId})`,
};

/**
 * One check per decision, in order of precedence. Wantlist leads: adding a release to the wantlist
 * fades its master (as a sync does), which would otherwise read as a fade. The fade check is the
 * deck's (`isFadedFor`): the release's own fade or its master's, two key probes.
 */
function checks(uid: string, { releaseId, masterId }: Subject): { decision: HistoryDecision; is: SQL; at: SQL }[] {
  const masterFade = sql`${fades.uid} = ${uid} AND ${fades.kind} = 'master' AND ${fades.id} = ${masterId}`;
  const releaseFade = sql`${fades.uid} = ${uid} AND ${fades.kind} = 'release' AND ${fades.id} = ${releaseId}`;
  const wanted = sql`${wantlistItems.uid} = ${uid} AND ${wantlistItems.releaseId} = ${releaseId}`;
  const blind = sql`${blindBuys.uid} = ${uid} AND ${blindBuys.releaseId} = ${releaseId}`;
  const passed = sql`${passes.uid} = ${uid} AND ${passes.releaseId} = ${releaseId}`;
  return [
    {
      decision: "wantlist",
      is: sql`EXISTS (SELECT 1 FROM ${wantlistItems} WHERE ${wanted})`,
      at: sql`(SELECT ${wantlistItems.addedAt} FROM ${wantlistItems} WHERE ${wanted})`,
    },
    {
      decision: "faded",
      is: sql`(EXISTS (SELECT 1 FROM ${fades} WHERE ${releaseFade}) OR EXISTS (SELECT 1 FROM ${fades} WHERE ${masterFade}))`,
      at: sql`COALESCE((SELECT ${fades.createdAt} FROM ${fades} WHERE ${releaseFade}), (SELECT ${fades.createdAt} FROM ${fades} WHERE ${masterFade}))`,
    },
    {
      decision: "blind_buy",
      is: sql`EXISTS (SELECT 1 FROM ${blindBuys} WHERE ${blind})`,
      at: sql`(SELECT ${blindBuys.createdAt} FROM ${blindBuys} WHERE ${blind})`,
    },
    {
      decision: "passed",
      is: sql`EXISTS (SELECT 1 FROM ${passes} WHERE ${passed})`,
      at: sql`(SELECT ${passes.createdAt} FROM ${passes} WHERE ${passed})`,
    },
  ];
}

function hasDecision(uid: string, subject: Subject): SQL {
  return or(...checks(uid, subject).map((check) => check.is))!;
}

/** The condition a History tab puts on its rows: a decision wins only where no earlier one holds. */
function filterCondition(uid: string, filter: HistoryFilter): SQL | undefined {
  if (filter === "all") return undefined;
  if (filter === "viewed") return sql`NOT ${hasDecision(uid, joined)}`;
  const all = checks(uid, joined);
  const index = all.findIndex((check) => check.decision === filter);
  return and(all[index]!.is, ...all.slice(0, index).map((check) => sql`NOT ${check.is}`));
}

/** Records that `uid` was shown the release's card now (a second showing moves the time). */
export function recordView(db: Db, uid: string, releaseId: number, now = new Date()): void {
  db.insert(history)
    .values({ uid, releaseId, viewedAt: now })
    .onConflictDoUpdate({ target: [history.uid, history.releaseId], set: { viewedAt: now } })
    .run();
}

interface HistoryCursor {
  viewedAt: number;
  releaseId: number;
}

function encodeCursor(cursor: HistoryCursor): string {
  return Buffer.from(`${cursor.viewedAt}:${cursor.releaseId}`).toString("base64url");
}

function decodeCursor(text: string): HistoryCursor | null {
  const match = /^(\d+):(\d+)$/.exec(Buffer.from(text, "base64url").toString("utf8"));
  return match ? { viewedAt: Number(match[1]), releaseId: Number(match[2]) } : null;
}

export type HistoryListResult = { error: string } | { page: HistoryPageDto };

/** `GET /history`: the collector's history rows, newest view first, in one tab. */
export function listHistory(db: Db, uid: string, query: Record<string, unknown>): HistoryListResult {
  const filter = (query.decision ?? "all") as HistoryFilter;
  if (!HISTORY_FILTERS.includes(filter)) return { error: `decision must be one of ${HISTORY_FILTERS.join(", ")}` };
  const limit = Number(query.limit ?? HISTORY_LIMIT_DEFAULT);
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMIT_MAX) {
    return { error: `limit must be an integer from 1 to ${HISTORY_LIMIT_MAX}` };
  }
  let cursor: HistoryCursor | null = null;
  if (query.cursor !== undefined) {
    cursor = typeof query.cursor === "string" ? decodeCursor(query.cursor) : null;
    if (!cursor) return { error: "cursor is not valid" };
  }

  const all = checks(uid, joined);
  const decision = sql<HistoryDecision | null>`CASE ${sql.join(
    all.map((check) => sql`WHEN ${check.is} THEN ${check.decision}`),
    sql` `,
  )} ELSE NULL END`;
  const decidedAt = sql<number | null>`CASE ${sql.join(
    all.map((check) => sql`WHEN ${check.is} THEN ${check.at}`),
    sql` `,
  )} ELSE NULL END`;
  // Seconds, as drizzle stores timestamps.
  const viewedAtSeconds = sql<number>`${history.viewedAt}`;

  const rows = db
    .select({ releaseId: history.releaseId, viewedAt: viewedAtSeconds, decision, decidedAt })
    .from(history)
    .innerJoin(releases, eq(releases.id, history.releaseId))
    .where(
      and(
        eq(history.uid, uid),
        cursor
          ? sql`(${history.viewedAt} < ${cursor.viewedAt} OR (${history.viewedAt} = ${cursor.viewedAt} AND ${history.releaseId} < ${cursor.releaseId}))`
          : undefined,
        filterCondition(uid, filter),
      ),
    )
    .orderBy(desc(history.viewedAt), desc(history.releaseId))
    .limit(limit)
    .all();

  const ids = rows.map((row) => row.releaseId);
  const stored = ids.length > 0 ? db.select().from(releases).where(inArray(releases.id, ids)).all() : [];
  const byId = new Map(stored.map((row) => [row.id, row]));
  const toIso = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000).toISOString());
  const items = rows.flatMap((row) => {
    const release = byId.get(row.releaseId);
    if (!release) return [];
    return [
      {
        release: mapReleaseRowToDto(release),
        viewedAt: toIso(row.viewedAt)!,
        decision: row.decision,
        decidedAt: row.decision ? toIso(row.decidedAt) : null,
      },
    ];
  });

  const last = rows[rows.length - 1];
  const nextCursor = rows.length === limit && last ? encodeCursor({ viewedAt: last.viewedAt, releaseId: last.releaseId }) : null;
  return { page: { items, nextCursor } };
}

/** Deletes the history rows viewed more than 30 days ago that have no decision. Returns how many went. */
export function pruneViewedHistory(db: Db, now = new Date()): number {
  const cutoff = new Date(now.getTime() - HISTORY_VIEWED_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const uids = db.selectDistinct({ uid: history.uid }).from(history).where(lt(history.viewedAt, cutoff)).all();
  let pruned = 0;
  for (const { uid } of uids) {
    pruned += db
      .delete(history)
      .where(and(eq(history.uid, uid), lt(history.viewedAt, cutoff), sql`NOT ${hasDecision(uid, bare)}`))
      .returning({ releaseId: history.releaseId })
      .all().length;
  }
  if (pruned > 0) logger.info(`Pruned ${pruned} viewed-only history row(s) older than ${HISTORY_VIEWED_RETENTION_DAYS} days`);
  return pruned;
}

const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function startHistoryPruneLoop(db: Db, intervalMs = PRUNE_INTERVAL_MS): () => void {
  pruneViewedHistory(db);
  const timer = setInterval(() => pruneViewedHistory(db), intervalMs);
  return () => clearInterval(timer);
}
