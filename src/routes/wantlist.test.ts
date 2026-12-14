import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { Express } from "express";
import { createDb, type Db } from "../db/client";
import { digitalMatches, discogsTokens, hiddenReleases, releases, wantlistItems } from "../db/schema";
import { encryptToken } from "../util/token-crypto";
import { and, eq } from "drizzle-orm";
import { DiscogsAuthError, DiscogsNotFoundError } from "../discogs-client";
import { createWantlistAddHandler } from "../indexing/wantlist-add-handler";
import { DiscogsQueue } from "../queue/discogs-queue";
import { createApp } from "../app";

const { verifyIdToken } = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));

vi.mock("firebase-admin/app", () => ({
  cert: vi.fn(),
  getApps: vi.fn(() => []),
  initializeApp: vi.fn(),
}));

vi.mock("firebase-admin/auth", () => ({
  getAuth: vi.fn(() => ({ verifyIdToken })),
}));

function asUser(app: Express, uid: string) {
  verifyIdToken.mockResolvedValue({ uid, email: "dp.ceolpan@gmail.com" });
  const auth = { Authorization: "Bearer test-token" };
  return {
    get: (url: string) => request(app).get(url).set(auth),
    delete: (url: string) => request(app).delete(url).set(auth),
    put: (url: string) => request(app).put(url).set(auth),
  };
}

describe("wantlist", () => {
  let dbPath: string;
  let db: Db;
  let queue: DiscogsQueue;
  let app: Express;

  function seedRelease(id: number, title: string, artist: string, numForSale: number | null, fetchedAt?: Date) {
    db.insert(releases)
      .values({
        id,
        title,
        videos: [],
        tracklist: [],
        year: 1990 + id,
        genres: [],
        styles: [],
        formats: [{ name: "Vinyl", descriptions: ["LP"] }],
        labels: [],
        artists: [{ id: id * 10, name: artist }],
        masterId: null,
        numForSale,
        numForSaleAt: fetchedAt ?? null,
      })
      .run();
  }

  function want(uid: string, releaseId: number, title: string, addedAt: Date | null = null) {
    db.insert(wantlistItems)
      .values({ uid, releaseId, masterId: null, title, artists: [{ id: 1, name: "Stored Artist" }], addedAt })
      .run();
  }

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `fader-test-${Date.now()}-${Math.random()}.sqlite`);
    db = createDb(dbPath);
    migrate(db, { migrationsFolder: "./drizzle" });
    queue = new DiscogsQueue(db);
    app = createApp({ db, queue });

    process.env.FIREBASE_PROJECT_ID = "test-project";
    process.env.FIREBASE_CLIENT_EMAIL = "test@test-project.iam.gserviceaccount.com";
    process.env.FIREBASE_PRIVATE_KEY = "test-key";
    process.env.ALLOWED_EMAILS = "dp.ceolpan@gmail.com";
    verifyIdToken.mockReset();

    seedRelease(1, "Common", "Zed", 40, new Date("2026-10-01T00:00:00Z"));
    seedRelease(2, "Scarce", "Mid", 1, new Date("2026-10-03T00:00:00Z"));
    seedRelease(3, "Unfetched", "Abe", null);
    seedRelease(4, "Gone", "Mid", 0, new Date("2026-10-02T00:00:00Z"));
    want("u1", 1, "Common", new Date("2026-01-01T00:00:00Z"));
    want("u1", 2, "Scarce", new Date("2026-03-01T00:00:00Z"));
    want("u1", 3, "Unfetched");
    want("u1", 4, "Gone", new Date("2026-02-01T00:00:00Z"));
    want("u1", 900, "Not Enriched", new Date("2026-04-01T00:00:00Z"));
    want("u1", 901, "Also Not Enriched");
    want("u2", 2, "Scarce");
    want("u2", 902, "Theirs Only");
  });

  afterEach(() => {
    queue.stop();
    db.$client.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      fs.rmSync(dbPath + suffix, { force: true });
    }
  });

  const ids = (body: { items: { releaseId: number }[] }) => body.items.map((item) => item.releaseId);

  it("requires a signed-in user", async () => {
    expect((await request(app).get("/wantlist")).status).toBe(401);
    expect((await request(app).get("/wantlist/unmatched")).status).toBe(401);
  });

  it("lists the enriched items fewest for sale first, items with no count last", async () => {
    db.update(releases)
      .set({ lowestPrice: 4.5, lowestPriceCurrency: "EUR", thumb: "https://i.discogs.com/t.jpg" })
      .where(eq(releases.id, 2))
      .run();
    const res = await asUser(app, "u1").get("/wantlist");

    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([4, 2, 1, 3]);
    expect(res.body).toMatchObject({
      page: 1,
      pageSize: 50,
      total: 4,
      unmatchedCount: 2,
      availabilityUpdatedAt: "2026-10-03T00:00:00.000Z",
    });
    expect(res.body.items[1]).toEqual({
      releaseId: 2,
      title: "Scarce",
      year: 1992,
      formats: [{ name: "Vinyl", descriptions: ["LP"] }],
      artists: [{ id: 20, name: "Mid" }],
      numForSale: 1,
      lowestPrice: 4.5,
      lowestPriceCurrency: "EUR",
      thumb: "https://i.discogs.com/t.jpg",
      addedAt: "2026-03-01T00:00:00.000Z",
      digitalMatches: [],
    });
  });

  it("shows a price only when it is in euro", async () => {
    db.update(releases).set({ lowestPrice: 4.5, lowestPriceCurrency: "USD" }).where(eq(releases.id, 2)).run();
    db.update(releases).set({ lowestPrice: 7, lowestPriceCurrency: null }).where(eq(releases.id, 4)).run();
    const res = await asUser(app, "u1").get("/wantlist");

    const price = (releaseId: number) =>
      res.body.items.find((item: { releaseId: number }) => item.releaseId === releaseId);
    expect(price(2)).toMatchObject({ lowestPrice: null, lowestPriceCurrency: null });
    expect(price(4)).toMatchObject({ lowestPrice: null, lowestPriceCurrency: null });
  });

  it("hides items with none for sale, keeping those with no count yet, and counts the tab without the filter", async () => {
    const res = await asUser(app, "u1").get("/wantlist?hideNoneForSale=true");

    expect(ids(res.body)).toEqual([2, 1, 3]);
    expect(res.body).toMatchObject({ total: 3, wantlistCount: 4, unmatchedCount: 2 });
    expect((await asUser(app, "u1").get("/wantlist?hideNoneForSale=false")).body.total).toBe(4);
  });

  describe("for-sale and price ranges", () => {
    beforeEach(() => {
      const price = (id: number, lowestPrice: number, lowestPriceCurrency: string) =>
        db.update(releases).set({ lowestPrice, lowestPriceCurrency }).where(eq(releases.id, id)).run();
      price(1, 12.5, "EUR");
      price(2, 4.5, "EUR");
      price(4, 30, "USD");
    });
    const get = (query: string) => asUser(app, "u1").get(`/wantlist?${query}`);

    it("keeps the items within a for-sale range, leaving out those with no count, and counts the tab without it", async () => {
      expect(ids((await get("minForSale=1")).body)).toEqual([2, 1]);
      expect(ids((await get("maxForSale=1")).body)).toEqual([4, 2]);
      const both = await get("minForSale=1&maxForSale=1");
      expect(ids(both.body)).toEqual([2]);
      expect(both.body).toMatchObject({ total: 1, wantlistCount: 4 });
      expect(ids((await get("maxForSale=0")).body)).toEqual([4]);
    });

    it("keeps the items within a price range in euro, leaving out other currencies and no price", async () => {
      expect(ids((await get("maxPrice=10")).body)).toEqual([2]);
      expect(ids((await get("minPrice=10")).body)).toEqual([1]);
      expect(ids((await get("minPrice=4.5&maxPrice=12.5")).body)).toEqual([2, 1]);
      expect((await get("minPrice=0")).body.total).toBe(2);
    });

    it("follows the other filters", async () => {
      expect(ids((await get("maxPrice=20&hideNoneForSale=true&minForSale=10")).body)).toEqual([1]);
    });

    it("rejects a bound that is not a number, is negative, or a count that is not whole", async () => {
      for (const query of [
        "minForSale=abc",
        "maxForSale=-1",
        "minForSale=1.5",
        "minPrice=",
        "maxPrice=-0.5",
        "minPrice=x",
      ]) {
        expect((await get(query)).status, query).toBe(400);
      }
    });

    it("rejects a minimum above its maximum", async () => {
      expect((await get("minForSale=5&maxForSale=2")).status).toBe(400);
      expect((await get("minPrice=9&maxPrice=3")).status).toBe(400);
    });
  });

  describe("haveMin", () => {
    beforeEach(() => {
      db.update(releases).set({ haveCount: 500 }).where(eq(releases.id, 1)).run();
      db.update(releases).set({ haveCount: 20 }).where(eq(releases.id, 2)).run();
    });
    const get = (query: string) => asUser(app, "u1").get(`/wantlist?${query}`);

    it("keeps the items with at least that many haves, leaving out those not enriched with them, and counts the tab without it", async () => {
      expect(ids((await get("haveMin=20")).body)).toEqual([2, 1]);
      const res = await get("haveMin=21");
      expect(ids(res.body)).toEqual([1]);
      expect(res.body).toMatchObject({ total: 1, wantlistCount: 4 });
      expect(ids((await get("haveMin=0")).body)).toEqual([2, 1]);
    });

    it("follows the other filters and rejects what is not a whole number of 0 or more", async () => {
      expect(ids((await get("haveMin=20&minForSale=10")).body)).toEqual([1]);
      for (const query of ["haveMin=abc", "haveMin=-1", "haveMin=1.5", "haveMin="]) {
        expect((await get(query)).status, query).toBe(400);
      }
    });
  });

  describe("availableOn", () => {
    const match = (releaseId: number, status: "album" | "tracks" | "none", store = "bandcamp") =>
      db
        .insert(digitalMatches)
        .values({ releaseId, store, status, url: null, tracks: [], trackCount: null, checkedAt: new Date() })
        .run();

    it("keeps the items with an album or some tracks on the store, not those with none or unchecked, and counts the tab without the filter", async () => {
      match(1, "album");
      match(2, "tracks");
      match(4, "none");

      const res = await asUser(app, "u1").get("/wantlist?availableOn=bandcamp");

      expect(ids(res.body)).toEqual([2, 1]);
      expect(res.body).toMatchObject({ total: 2, wantlistCount: 4, unmatchedCount: 2 });
    });

    it("follows the other filters, and shows nothing when nothing was found", async () => {
      match(1, "album");
      match(4, "album");

      expect(ids((await asUser(app, "u1").get("/wantlist?availableOn=bandcamp&hideNoneForSale=true")).body)).toEqual([1]);
      expect((await asUser(app, "u2").get("/wantlist?availableOn=bandcamp")).body.total).toBe(0);
    });

    it("only counts matches for the store asked about", async () => {
      match(1, "album", "beatport");
      expect((await asUser(app, "u1").get("/wantlist?availableOn=bandcamp")).body.total).toBe(0);
    });

    it("rejects an unknown store", async () => {
      expect((await asUser(app, "u1").get("/wantlist?availableOn=beatport")).status).toBe(400);
    });
  });

  it("searches the title and artist names, every word, ignoring case, with the tab count unfiltered", async () => {
    expect(ids((await asUser(app, "u1").get("/wantlist?q=scarce")).body)).toEqual([2]);
    const byArtist = await asUser(app, "u1").get("/wantlist?q=%20MID%20");
    expect(ids(byArtist.body)).toEqual([4, 2]);
    expect(byArtist.body).toMatchObject({ total: 2, wantlistCount: 4 });
    expect(ids((await asUser(app, "u1").get("/wantlist?q=mid%20scar")).body)).toEqual([2]);
    expect(ids((await asUser(app, "u1").get("/wantlist?q=%25")).body)).toEqual([]);
    expect((await asUser(app, "u1").get("/wantlist?q=")).body.total).toBe(4);
  });

  it("rejects a search that is too long", async () => {
    expect((await asUser(app, "u1").get(`/wantlist?q=${"a".repeat(101)}`)).status).toBe(400);
  });

  it("sorts by date added (newest first, undated last), artist and title", async () => {
    expect(ids((await asUser(app, "u1").get("/wantlist?sort=-addedAt")).body)).toEqual([2, 4, 1, 3]);
    expect(ids((await asUser(app, "u1").get("/wantlist?sort=artist")).body)).toEqual([3, 2, 4, 1]);
    expect(ids((await asUser(app, "u1").get("/wantlist?sort=title")).body)).toEqual([1, 4, 2, 3]);
  });

  it("pages the wantlist", async () => {
    const res = await asUser(app, "u1").get("/wantlist?pageSize=3&page=2");

    expect(ids(res.body)).toEqual([3]);
    expect(res.body).toMatchObject({ page: 2, pageSize: 3, total: 4 });
  });

  it("rejects invalid paging and sort", async () => {
    for (const query of ["page=0", "pageSize=abc", "pageSize=1000", "sort=rating"]) {
      expect((await asUser(app, "u1").get(`/wantlist?${query}`)).status).toBe(400);
    }
    expect((await asUser(app, "u1").get("/wantlist/unmatched?page=0")).status).toBe(400);
  });

  it("lists items without a release row only under unmatched, with the stored title and artists", async () => {
    const res = await asUser(app, "u1").get("/wantlist/unmatched");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ page: 1, pageSize: 50, total: 2, wantlistCount: 4 });
    expect(res.body.items).toEqual([
      {
        releaseId: 900,
        title: "Not Enriched",
        artists: [{ id: 1, name: "Stored Artist" }],
        source: "Discogs wantlist",
        addedAt: "2026-04-01T00:00:00.000Z",
      },
      {
        releaseId: 901,
        title: "Also Not Enriched",
        artists: [{ id: 1, name: "Stored Artist" }],
        source: "Discogs wantlist",
        addedAt: null,
      },
    ]);
  });

  it("moves an item to the wantlist once its release row exists", async () => {
    seedRelease(900, "Not Enriched", "Someone", 5, new Date("2026-10-04T00:00:00Z"));

    const wantlist = await asUser(app, "u1").get("/wantlist");
    const unmatched = await asUser(app, "u1").get("/wantlist/unmatched");

    expect(ids(wantlist.body)).toEqual([4, 2, 900, 1, 3]);
    expect(ids(unmatched.body)).toEqual([901]);
  });


  describe("removing an item", () => {
    const remove = vi.fn<(releaseId: number) => Promise<void>>();

    beforeEach(() => {
      process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
      remove.mockReset().mockResolvedValue();
      db.insert(discogsTokens)
        .values({ uid: "u1", tokenEncrypted: encryptToken("tok"), username: "dan", createdAt: new Date() })
        .run();
      db.insert(hiddenReleases).values({ uid: "u1", releaseId: 2 }).run();
      queue.registerHandler("wantlist_remove", async ({ uid, releaseId }) => {
        await remove(releaseId);
        db.delete(wantlistItems).where(and(eq(wantlistItems.uid, uid), eq(wantlistItems.releaseId, releaseId))).run();
      });
      queue.start();
    });

    it("queues the removal at inline priority, ahead of sync and enrichment work, and answers 204", async () => {
      const res = await asUser(app, "u1").delete("/wantlist/2");

      expect(res.status).toBe(204);
      expect(remove).toHaveBeenCalledWith(2);
      expect(ids((await asUser(app, "u1").get("/wantlist")).body)).toEqual([4, 1, 3]);
    });

    it("runs ahead of background jobs already waiting", async () => {
      for (let releaseId = 100; releaseId < 105; releaseId += 1) {
        queue.enqueue({ runId: "bg", type: "release_detail", payload: { uid: "u1", releaseId } });
      }
      const row = db.$client.prepare("select priority from discogs_queue_jobs order by id desc limit 1");
      expect((row.get() as { priority: number }).priority).toBe(0);

      expect((await asUser(app, "u1").delete("/wantlist/2")).status).toBe(204);
      const job = db.$client
        .prepare("select priority from discogs_queue_jobs where type = 'wantlist_remove'")
        .get() as { priority: number };
      expect(job.priority).toBe(10);
    });

    it("404s a release that is not on the wantlist, and never touches another collector's", async () => {
      expect((await asUser(app, "u1").delete("/wantlist/902")).status).toBe(404);
      expect((await asUser(app, "u1").delete("/wantlist/abc")).status).toBe(400);
      expect(remove).not.toHaveBeenCalled();
    });

    it("asks for a token when there is none", async () => {
      expect((await asUser(app, "u2").delete("/wantlist/902")).status).toBe(409);
    });

    it("reports a refused token as 400, not 401, and keeps the item", async () => {
      remove.mockRejectedValue(new DiscogsAuthError("no"));
      queue.registerHandler("wantlist_remove", async () => {
        throw new DiscogsAuthError("no");
      });

      expect((await asUser(app, "u1").delete("/wantlist/2")).status).toBe(400);
      expect(ids((await asUser(app, "u1").get("/wantlist")).body)).toContain(2);
    });
  });

  describe("adding an item", () => {
    const add = vi.fn<(username: string, releaseId: number, token: string) => Promise<never>>();

    beforeEach(() => {
      process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
      add.mockReset().mockResolvedValue(undefined as never);
      db.insert(discogsTokens)
        .values({ uid: "u1", tokenEncrypted: encryptToken("tok"), username: "dan", createdAt: new Date() })
        .run();
      seedRelease(5, "Fresh", "New", 3);
      queue.registerHandler(
        "wantlist_add",
        createWantlistAddHandler({ db, enqueue: (job) => queue.enqueue(job), getToken: () => "tok", addWantlistItem: add }),
      );
      queue.start();
    });

    it("adds the release on Discogs at inline priority, and it is on the wantlist and hidden at once", async () => {
      const res = await asUser(app, "u1").put("/wantlist/5");

      expect(res.status).toBe(204);
      expect(add).toHaveBeenCalledWith("dan", 5, "tok");
      expect(ids((await asUser(app, "u1").get("/wantlist")).body)).toContain(5);
      expect(db.select().from(hiddenReleases).where(and(eq(hiddenReleases.uid, "u1"), eq(hiddenReleases.releaseId, 5))).get()).toBeDefined();
      const job = db.$client.prepare("select priority from discogs_queue_jobs where type = 'wantlist_add'").get() as { priority: number };
      expect(job.priority).toBe(10);
    });

    it("400s a bad id and asks for a token when there is none", async () => {
      expect((await asUser(app, "u1").put("/wantlist/abc")).status).toBe(400);
      expect((await asUser(app, "u2").put("/wantlist/5")).status).toBe(409);
      expect(add).not.toHaveBeenCalled();
    });

    it("404s a release Discogs does not have, and reports a refused token as 400", async () => {
      add.mockRejectedValueOnce(new DiscogsNotFoundError("gone"));
      expect((await asUser(app, "u1").put("/wantlist/5")).status).toBe(404);

      add.mockRejectedValueOnce(new DiscogsAuthError("no"));
      expect((await asUser(app, "u1").put("/wantlist/5")).status).toBe(400);
      expect(ids((await asUser(app, "u1").get("/wantlist")).body)).not.toContain(5);
    });
  });

  it("never shows another collector's wantlist", async () => {
    const wantlist = await asUser(app, "u2").get("/wantlist");
    const unmatched = await asUser(app, "u2").get("/wantlist/unmatched");
    const stranger = await asUser(app, "u3").get("/wantlist");

    expect(ids(wantlist.body)).toEqual([2]);
    expect(ids(unmatched.body)).toEqual([902]);
    expect(stranger.body).toMatchObject({ items: [], total: 0, unmatchedCount: 0, availabilityUpdatedAt: null });
  });
});
