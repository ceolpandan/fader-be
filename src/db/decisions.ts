import { and, eq, sql, type SQL } from "drizzle-orm";
import type { Db } from "./client";
import { isCoveredByFadeFor } from "./fades";
import { blindBuys, passes, releases } from "./schema";

/**
 * The per-collector decisions besides Fade (fader-ui docs/adr/0006-decisions-and-history.md):
 * Pass and Blind buy, both exact-release.
 */

/** SQL condition: `uid` passed the release. One primary-key probe per row. */
export function isPassedFor(uid: string): SQL {
  return sql`EXISTS (SELECT 1 FROM ${passes} WHERE ${passes.uid} = ${uid} AND ${passes.releaseId} = ${releases.id})`;
}

export function isNotPassedFor(uid: string): SQL {
  return sql`NOT ${isPassedFor(uid)}`;
}

/** SQL condition: the release is not marked blind buy by `uid`. One primary-key probe per row. */
export function isNotBlindBuyFor(uid: string): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM ${blindBuys} WHERE ${blindBuys.uid} = ${uid} AND ${blindBuys.releaseId} = ${releases.id})`;
}

/** The ids of the releases `uid` passed: the lead of the Revisit deck, which is never large. */
export function passedIdsOf(uid: string): SQL {
  return sql`SELECT ${passes.releaseId} FROM ${passes} WHERE ${passes.uid} = ${uid}`;
}

/** Ends `uid`'s pass on one release: another decision on it (Blind buy, Wantlist) replaces the pass. */
export function endPass(db: Db, uid: string, releaseId: number): void {
  db.delete(passes).where(and(eq(passes.uid, uid), eq(passes.releaseId, releaseId))).run();
}

/** Ends `uid`'s passes on every release one of their fades now covers: a fade replaces the pass. */
export function endPassesCoveredByFades(db: Db, uid: string): void {
  db.delete(passes)
    .where(and(eq(passes.uid, uid), isCoveredByFadeFor(uid, passes.releaseId)))
    .run();
}
