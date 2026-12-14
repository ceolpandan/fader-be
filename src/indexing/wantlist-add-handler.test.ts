import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createDb, type Db } from "../db/client";
import {
  discogsProfiles,
  discogsTokens,
  fades,
  hiddenReleases,
  masterVersions,
  passes,
  releases,
  wantlistItems,
} from "../db/schema";
import { DiscogsAuthError, DiscogsNotFoundError } from "../discogs-client";
import { NonRetryableError, type EnqueueInput } from "../queue/discogs-queue";
import type { DiscogsListItem } from "../types/discogs-api";
import { createWantlistAddHandler, WantlistReleaseNotFoundError } from "./wantlist-add-handler";

describe("wantlist_add handler", () => {
  let dbPath: string;
  let db: Db;
  const addWantlistItem = vi.fn<(username: string, releaseId: number, token: string) => Promise<DiscogsListItem>>();
  const enqueue = vi.fn<(job: EnqueueInput) => number>();
  const context = { runId: "r", jobId: 1 };

  const handler = (token: string | null = "tok") =>
    createWantlistAddHandler({ db, enqueue, getToken: () => token, addWantlistItem });

  const answer = (id: number, masterId: number, title = `Want ${id}`): DiscogsListItem => ({
    id,
    date_added: "2026-12-14T10:00:00-08:00",
    basic_information: { id, master_id: masterId, title, artists: [{ id: 7, name: "Artist" }] },
  });

  const of = <T extends { uid: string }>(rows: T[], uid = "u1") => rows.filter((row) => row.uid === uid);

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `fader-test-${Date.now()}-${Math.random()}.sqlite`);
    db = createDb(dbPath);
    migrate(db, { migrationsFolder: "./drizzle" });
    db.insert(discogsTokens).values({ uid: "u1", tokenEncrypted: "x", username: "dan", createdAt: new Date() }).run();
    db.insert(discogsProfiles)
      .values({ uid: "u1", username: "dan", collectionCount: 5, wantlistCount: 0, fetchedAt: new Date() })
      .run();
    addWantlistItem.mockReset();
    enqueue.mockReset().mockReturnValue(1);
  });

  afterEach(() => {
    db.$client.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      fs.rmSync(dbPath + suffix, { force: true });
    }
  });

  it("adds the release on Discogs, then mirrors it, hides it and counts it", async () => {
    addWantlistItem.mockResolvedValue(answer(5, 0));

    await handler()({ uid: "u1", releaseId: 5 }, context);

    expect(addWantlistItem).toHaveBeenCalledWith("dan", 5, "tok");
    const [item] = of(db.select().from(wantlistItems).all());
    expect(item).toMatchObject({ releaseId: 5, masterId: null, title: "Want 5", artists: [{ id: 7, name: "Artist" }] });
    expect(item!.addedAt?.toISOString()).toBe("2026-12-14T18:00:00.000Z");
    expect(of(db.select().from(hiddenReleases).all()).map((row) => row.releaseId)).toEqual([5]);
    expect(db.select().from(discogsProfiles).get()!.wantlistCount).toBe(1);
    expect(db.select().from(fades).all()).toEqual([]);
  });

  it("fades the master as a sync would, dropping the release's own fade and its pass", async () => {
    db.insert(masterVersions).values([{ masterId: 50, releaseId: 5 }, { masterId: 50, releaseId: 6 }]).run();
    db.insert(fades).values({ uid: "u1", kind: "release", id: 5, createdAt: new Date() }).run();
    db.insert(passes).values([{ uid: "u1", releaseId: 5, createdAt: new Date() }, { uid: "u2", releaseId: 5, createdAt: new Date() }]).run();
    addWantlistItem.mockResolvedValue(answer(5, 50));

    await handler()({ uid: "u1", releaseId: 5 }, context);

    expect(db.select({ kind: fades.kind, id: fades.id, lookupStatus: fades.lookupStatus }).from(fades).all()).toEqual([
      { kind: "master", id: 50, lookupStatus: "done" },
    ]);
    expect(enqueue).not.toHaveBeenCalled();
    expect(db.select().from(passes).all().map((row) => row.uid)).toEqual(["u2"]);
  });

  it("queues a lookup for a master whose versions are not stored yet", async () => {
    addWantlistItem.mockResolvedValue(answer(5, 60));

    await handler()({ uid: "u1", releaseId: 5 }, context);

    expect(db.select({ id: fades.id, lookupStatus: fades.lookupStatus }).from(fades).all()).toEqual([{ id: 60, lookupStatus: "pending" }]);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ type: "fade_lookup", payload: { uid: "u1", kind: "master", id: 60 } }));
  });

  it("leaves a master fade the collector already has alone", async () => {
    const made = new Date("2026-01-01T00:00:00Z");
    db.insert(fades).values({ uid: "u1", kind: "master", id: 50, createdAt: made, title: "Mine" }).run();
    addWantlistItem.mockResolvedValue(answer(5, 50));

    await handler()({ uid: "u1", releaseId: 5 }, context);

    expect(db.select().from(fades).all()).toMatchObject([{ id: 50, createdAt: made, title: "Mine" }]);
  });

  it("falls back to the stored release when Discogs answers without the want", async () => {
    db.insert(releases)
      .values({ id: 5, title: "Stored", genres: [], styles: [], formats: [], artists: [{ id: 3, name: "S" }], masterId: 70 })
      .run();
    addWantlistItem.mockResolvedValue(undefined as unknown as DiscogsListItem);

    await handler()({ uid: "u1", releaseId: 5 }, context);

    expect(of(db.select().from(wantlistItems).all())).toMatchObject([{ releaseId: 5, masterId: 70, title: "Stored" }]);
  });

  it("is harmless when the release is already on the wantlist", async () => {
    addWantlistItem.mockResolvedValue(answer(5, 0));
    await handler()({ uid: "u1", releaseId: 5 }, context);
    await handler()({ uid: "u1", releaseId: 5 }, context);

    expect(of(db.select().from(wantlistItems).all())).toHaveLength(1);
    expect(db.select().from(discogsProfiles).get()!.wantlistCount).toBe(1);
  });

  it("changes nothing locally when Discogs refuses", async () => {
    addWantlistItem.mockRejectedValue(new DiscogsAuthError("no"));

    await expect(handler()({ uid: "u1", releaseId: 5 }, context)).rejects.toBeInstanceOf(DiscogsAuthError);
    expect(db.select().from(wantlistItems).all()).toEqual([]);
    expect(db.select().from(hiddenReleases).all()).toEqual([]);
  });

  it("fails without retries for a release Discogs does not have", async () => {
    addWantlistItem.mockRejectedValue(new DiscogsNotFoundError("gone"));

    await expect(handler()({ uid: "u1", releaseId: 5 }, context)).rejects.toBeInstanceOf(WantlistReleaseNotFoundError);
  });

  it("fails without a token", async () => {
    await expect(handler(null)({ uid: "u1", releaseId: 5 }, context)).rejects.toBeInstanceOf(NonRetryableError);
    expect(addWantlistItem).not.toHaveBeenCalled();
  });
});
