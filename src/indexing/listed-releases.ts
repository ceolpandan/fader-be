import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { fades, hiddenReleases, type ReleaseArtistStub } from "../db/schema";
import type { DiscogsListItem } from "../types/discogs-api";
import { hasStoredVersions } from "./fade-lookup-handler";

/** A release on a collector's Discogs wantlist or in their collection, as Fader mirrors it. */
export interface ListEntry {
  releaseId: number;
  /** Null for a release without a master (Discogs sends `0`). */
  masterId: number | null;
  title: string;
  artists: ReleaseArtistStub[];
  addedAt: Date | null;
}

export function toEntry(item: DiscogsListItem): ListEntry {
  const info = item.basic_information;
  const addedAt = item.date_added ? new Date(item.date_added) : null;
  return {
    releaseId: item.id,
    masterId: info.master_id || null,
    title: info.title,
    artists: (info.artists ?? []).map((artist) => ({ id: artist.id, name: artist.name })),
    addedAt: addedAt && !Number.isNaN(addedAt.getTime()) ? addedAt : null,
  };
}

/**
 * What being on the wantlist or in the collection does to a release, for the sync and for a
 * wantlist add: it is hidden and loses its release fade, and when it has a master the collector
 * has not faded, the master is faded, which fades every other version of it. A fade the
 * collector made themselves is never touched. Run it inside the caller's transaction.
 *
 * Returns the masters whose versions are not stored yet: queue a fade lookup for each.
 */
export function hideListedReleases(db: Db, uid: string, entries: Iterable<ListEntry>, now: Date): number[] {
  const masters = new Map<number, ListEntry>();
  for (const entry of entries) {
    db.insert(hiddenReleases).values({ uid, releaseId: entry.releaseId }).onConflictDoNothing().run();
    db.delete(fades)
      .where(and(eq(fades.uid, uid), eq(fades.kind, "release"), eq(fades.id, entry.releaseId)))
      .run();
    if (entry.masterId !== null && !masters.has(entry.masterId)) masters.set(entry.masterId, entry);
  }

  const lookups: number[] = [];
  for (const [masterId, entry] of masters) {
    const existing = db
      .select({ id: fades.id })
      .from(fades)
      .where(and(eq(fades.uid, uid), eq(fades.kind, "master"), eq(fades.id, masterId)))
      .get();
    if (existing) continue;

    const needsLookup = !hasStoredVersions(db, masterId);
    db.insert(fades)
      .values({
        uid,
        kind: "master",
        id: masterId,
        createdAt: now,
        lookupStatus: needsLookup ? "pending" : "done",
        title: entry.title,
        artists: entry.artists,
      })
      .run();
    if (needsLookup) lookups.push(masterId);
  }
  return lookups;
}
