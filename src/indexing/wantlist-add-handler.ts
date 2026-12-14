import { count, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { endPass } from "../db/decisions";
import { discogsProfiles, discogsTokens, releases, wantlistItems, type WantlistAddPayload } from "../db/schema";
import { NonRetryableError, type EnqueueInput, type JobHandler } from "../queue/discogs-queue";
import { DiscogsNotFoundError } from "../discogs-client";
import type { DiscogsListItem } from "../types/discogs-api";
import { enqueueFadeLookup } from "./fade-lookup-handler";
import { hideListedReleases, toEntry, type ListEntry } from "./listed-releases";

export interface WantlistAddHandlerDeps {
  db: Db;
  enqueue: (job: EnqueueInput) => number;
  /** The collector's Discogs token, or null when they have none (the job then fails). */
  getToken: (uid: string) => string | null;
  addWantlistItem: (username: string, releaseId: number, token: string) => Promise<DiscogsListItem>;
}

/** Discogs has no release with the id: the job fails without retries, and the request answers 404. */
export class WantlistReleaseNotFoundError extends NonRetryableError {}

/**
 * Adds a release to the collector's Discogs wantlist and then to the mirror of it, so it shows on
 * the Wantlist page and is Hidden in Explore without waiting for a sync. It does what the sync
 * would do for it (`hideListedReleases`): hidden, its release fade gone, its master faded. A pass
 * on it ends. Nothing local changes when Discogs refuses.
 */
export function createWantlistAddHandler(deps: WantlistAddHandlerDeps): JobHandler<WantlistAddPayload> {
  const { db } = deps;

  return async ({ uid, releaseId }) => {
    const token = deps.getToken(uid);
    const username = db
      .select({ username: discogsTokens.username })
      .from(discogsTokens)
      .where(eq(discogsTokens.uid, uid))
      .get()?.username;
    if (!token || !username) throw new NonRetryableError("No Discogs token saved");

    let want: DiscogsListItem | undefined;
    try {
      want = await deps.addWantlistItem(username, releaseId, token);
    } catch (err) {
      if (err instanceof DiscogsNotFoundError) throw new WantlistReleaseNotFoundError(err.message);
      throw err;
    }
    const entry = entryFor(db, releaseId, want);
    const now = new Date();

    db.transaction(() => {
      db.insert(wantlistItems)
        .values({ uid, ...entry, addedAt: entry.addedAt ?? now })
        .onConflictDoNothing()
        .run();
      for (const masterId of hideListedReleases(db, uid, [entry], now)) {
        enqueueFadeLookup(deps.enqueue, uid, "master", masterId);
      }
      endPass(db, uid, releaseId);
      const total = db.select({ n: count() }).from(wantlistItems).where(eq(wantlistItems.uid, uid)).get()!.n;
      db.update(discogsProfiles).set({ wantlistCount: total }).where(eq(discogsProfiles.uid, uid)).run();
    });
  };
}

/** The mirror row: what Discogs answered, else what is stored for the release. */
function entryFor(db: Db, releaseId: number, want: DiscogsListItem | undefined): ListEntry {
  if (want?.basic_information) return { ...toEntry(want), releaseId };
  const stored = db
    .select({ masterId: releases.masterId, title: releases.title, artists: releases.artists })
    .from(releases)
    .where(eq(releases.id, releaseId))
    .get();
  return {
    releaseId,
    masterId: stored?.masterId ?? null,
    title: stored?.title ?? "",
    artists: stored?.artists ?? [],
    addedAt: null,
  };
}
