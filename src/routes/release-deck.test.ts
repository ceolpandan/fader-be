import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { Express } from "express";
import { eq } from "drizzle-orm";
import { createDb, type Db } from "../db/client";
import { fades, hiddenReleases, releases, userSettings } from "../db/schema";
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

/** The release's place on the Shuffle ring, as the `shuffle_key` column works it out. */
const shuffleKey = (id: number) => Number((BigInt(id) * 2654435761n) % 4294967296n);

interface DeckBody {
  items: { id: number; title: string }[];
  nextCursor: string | null;
  start: number | null;
}

describe("GET /releases/deck and /releases/count", () => {
  let dbPath: string;
  let db: Db;
  let queue: DiscogsQueue;
  let app: Express;

  const get = (url: string) => request(app).get(url).set("Authorization", "Bearer test-token");

  function seedRelease(
    id: number,
    overrides: Partial<{
      year: number | null;
      styles: string[];
      formats: { name: string; descriptions: string[] }[];
      masterId: number | null;
      versionCount: number;
      ratingAverage: number | null;
      haveCount: number | null;
      wantCount: number | null;
      obtainability: number;
    }> = {},
  ) {
    db.insert(releases)
      .values({
        id,
        title: `Release ${id}`,
        year: "year" in overrides ? overrides.year : 2000,
        genres: [],
        styles: overrides.styles ?? [],
        formats: overrides.formats ?? [],
        artists: [],
        masterId: overrides.masterId ?? null,
        versionCount: overrides.versionCount ?? 1,
        ratingAverage: overrides.ratingAverage ?? null,
        ratingCount: overrides.ratingAverage == null ? null : 3,
        haveCount: overrides.haveCount ?? null,
        wantCount: overrides.wantCount ?? null,
        obtainability: overrides.obtainability ?? 2,
      })
      .run();
  }

  const ids = (body: DeckBody) => body.items.map((item) => item.id);

  /** Every release of the deck, `limit` at a time, following the cursor to the end. */
  async function readAll(query: string, limit = 2): Promise<number[]> {
    const all: number[] = [];
    let cursor: string | null = null;
    for (let batch = 0; batch < 50; batch++) {
      const url: string = `/releases/deck?${query}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await get(url);
      expect(res.status).toBe(200);
      const body = res.body as DeckBody;
      all.push(...ids(body));
      if (!body.nextCursor) return all;
      cursor = body.nextCursor;
    }
    throw new Error("the deck never ended");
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
    verifyIdToken.mockResolvedValue({ uid: "test-uid", email: "dp.ceolpan@gmail.com" });
  });

  afterEach(() => {
    queue.stop();
    db.$client.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      fs.rmSync(dbPath + suffix, { force: true });
    }
  });

  describe("Shuffle", () => {
    const seedTen = () => {
      for (let id = 1; id <= 10; id++) seedRelease(id);
    };
    /** The ids in ring order from `start`: keys at or past it, then the keys below it. */
    const ringFrom = (start: number, idList: number[]) => {
      const byKey = [...idList].sort((a, b) => shuffleKey(a) - shuffleKey(b));
      return [...byKey.filter((id) => shuffleKey(id) >= start), ...byKey.filter((id) => shuffleKey(id) < start)];
    };

    it("is the default sort, and picks a start when none is given", async () => {
      seedTen();

      const res = await get("/releases/deck");

      expect(res.status).toBe(200);
      const body = res.body as DeckBody;
      expect(Number.isInteger(body.start)).toBe(true);
      expect(ids(body)).toEqual(ringFrom(body.start!, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
      expect(body.nextCursor).toBeNull();
    });

    it("walks the ring from the start, wraps, and ends where it began", async () => {
      seedTen();
      const start = shuffleKey(6);

      const all = await readAll(`start=${start}`, 3);

      expect(all).toEqual(ringFrom(start, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
      expect(all[0]).toBe(6);
      expect(new Set(all).size).toBe(10);
    });

    it("gives the same deck for the same start", async () => {
      seedTen();

      const first = await get("/releases/deck?start=12345&limit=4");
      const again = await get("/releases/deck?start=12345&limit=4");

      expect(ids(again.body)).toEqual(ids(first.body));
      expect(again.body.start).toBe(12345);
    });

    it("returns every field a release card shows", async () => {
      seedRelease(1, { formats: [{ name: "Vinyl", descriptions: ['12"'] }], masterId: 9, versionCount: 3, ratingAverage: 4.5 });

      const res = await get("/releases/deck");

      expect(res.body.items[0]).toMatchObject({
        id: 1,
        title: "Release 1",
        formats: [{ name: "Vinyl", descriptions: ['12"'] }],
        masterId: 9,
        versionCount: 3,
        ratingAverage: 4.5,
        ratingCount: 3,
        enriched: false,
        tracklist: [],
        videos: [],
      });
    });
  });

  describe("what it leaves out", () => {
    it("leaves out the collector's faded and hidden releases and missing ones, and nobody else's", async () => {
      for (let id = 1; id <= 6; id++) seedRelease(id, { masterId: id === 2 || id === 3 ? 50 : null });
      const now = new Date();
      db.insert(fades)
        .values([
          { uid: "test-uid", kind: "master", id: 50, createdAt: now },
          { uid: "someone-else", kind: "release", id: 4, createdAt: now },
        ])
        .run();
      db.insert(hiddenReleases).values([{ uid: "test-uid", releaseId: 5 }, { uid: "someone-else", releaseId: 1 }]).run();
      db.update(releases).set({ missingAt: now }).where(eq(releases.id, 6)).run();

      expect((await readAll("sort=-year")).sort()).toEqual([1, 4]);
      expect((await get("/releases/count")).body).toEqual({ total: 2 });

      verifyIdToken.mockResolvedValue({ uid: "someone-else", email: "dp.ceolpan@gmail.com" });
      expect((await readAll("sort=-year")).sort()).toEqual([2, 3, 5]);
      expect((await get("/releases/count")).body).toEqual({ total: 3 });
    });

    it("applies the selection's filters to the deck and its count", async () => {
      seedRelease(1, { styles: ["Dub Techno"] });
      seedRelease(2, { styles: ["Ambient"] });
      seedRelease(3, { styles: ["Dub Techno", "Minimal"] });

      expect((await readAll("style=Dub%20Techno")).sort()).toEqual([1, 3]);
      expect((await get("/releases/count?style=Dub%20Techno&sort=-year&cursor=ignored")).body).toEqual({ total: 2 });
    });

    it("continues after the cursor when a release past it is faded meanwhile", async () => {
      for (let id = 1; id <= 6; id++) seedRelease(id, { year: 2000 + id });
      const first = await get("/releases/deck?sort=year&limit=2");
      expect(ids(first.body)).toEqual([1, 2]);

      db.insert(fades).values({ uid: "test-uid", kind: "release", id: 3, createdAt: new Date() }).run();
      const next = await get(`/releases/deck?sort=year&limit=2&cursor=${first.body.nextCursor}`);

      expect(ids(next.body)).toEqual([4, 5]);
    });

    it("continues after the cursor when the filters change", async () => {
      for (let id = 1; id <= 6; id++) seedRelease(id, { year: 2000 + id, styles: id % 2 === 0 ? ["House"] : ["Techno"] });
      const first = await get("/releases/deck?sort=year&limit=2");

      const next = await get(`/releases/deck?sort=year&limit=2&style=House&cursor=${first.body.nextCursor}`);

      expect(ids(next.body)).toEqual([4, 6]);
    });
  });

  describe("orders", () => {
    it("lists the most versions first", async () => {
      seedRelease(1, { versionCount: 2 });
      seedRelease(2, { versionCount: 7 });
      seedRelease(3, { versionCount: 2 });
      seedRelease(4, { versionCount: 1 });

      expect(await readAll("sort=-versions", 1)).toEqual([2, 1, 3, 4]);
    });

    it("lists by year either way, with releases with no year last", async () => {
      seedRelease(1, { year: 1995 });
      seedRelease(2, { year: null });
      seedRelease(3, { year: 2001 });
      seedRelease(4, { year: 1995 });
      seedRelease(5, { year: null });

      expect(await readAll("sort=year", 2)).toEqual([1, 4, 3, 2, 5]);
      expect(await readAll("sort=-year", 2)).toEqual([3, 4, 1, 2, 5]);
    });

    it("lists the best rated first, with unrated releases last", async () => {
      seedRelease(1, { ratingAverage: 3.5 });
      seedRelease(2);
      seedRelease(3, { ratingAverage: 4.8 });
      seedRelease(4, { ratingAverage: 3.5 });
      seedRelease(5);

      expect(await readAll("sort=-rating", 2)).toEqual([3, 4, 1, 2, 5]);
    });

    it("lists the rarest first, ties to the more wanted, with unranked releases last", async () => {
      db.insert(userSettings).values({ uid: "test-uid", rarityHaveMax: 10, updatedAt: new Date() }).run();
      seedRelease(1, { haveCount: 2, wantCount: 4 }); // 2 wants per have
      seedRelease(2, { haveCount: 0, wantCount: 5 }); // 5
      seedRelease(3, { haveCount: 4, wantCount: 8 }); // 2, more wanted than 1
      seedRelease(4, { haveCount: 50, wantCount: 500 }); // above the ceiling: unranked
      seedRelease(5); // not enriched: unranked

      expect(await readAll("sort=-rarity", 2)).toEqual([2, 3, 1, 4, 5]);
    });

    it("puts obtainable first ahead of the sort, vinyl only", async () => {
      const vinyl = [{ name: "Vinyl", descriptions: [] }];
      seedRelease(1, { formats: vinyl, obtainability: 2, year: 1990 });
      seedRelease(2, { formats: vinyl, obtainability: 0, year: 2005 });
      seedRelease(3, { formats: vinyl, obtainability: 1, year: 1980 });
      seedRelease(4, { formats: vinyl, obtainability: 0, year: 1999 });
      seedRelease(5, { formats: [{ name: "CD", descriptions: [] }], obtainability: 0 });

      expect(await readAll("sort=year&obtainableFirst=true", 2)).toEqual([4, 2, 3, 1]);
      expect((await get("/releases/count?obtainableFirst=true")).body).toEqual({ total: 4 });
    });
  });

  describe("invalid input", () => {
    it.each([
      ["sort=title", "sort must be one of shuffle, -versions, -rarity, -rating, -year, year"],
      ["start=-1", "start must be an integer from 0 to 4294967295"],
      ["start=4294967296", "start must be an integer from 0 to 4294967295"],
      ["limit=0", "limit must be an integer from 1 to 100"],
      ["limit=101", "limit must be an integer from 1 to 100"],
      ["cursor=not-a-cursor", "cursor is not valid"],
      ["cursor=eyJvcmRlciI6MX0", "cursor is not valid"],
      ["yearMin=abc", "yearMin must be an integer"],
    ])("answers 400 for %s", async (query, error) => {
      const res = await get(`/releases/deck?${query}`);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error });
    });

    it("refuses a cursor read in another order", async () => {
      for (let id = 1; id <= 3; id++) seedRelease(id);
      const first = await get("/releases/deck?sort=year&limit=1");

      const res = await get(`/releases/deck?sort=-year&cursor=${first.body.nextCursor}`);

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/another sort/);
    });

    it("answers 400 for a count with an invalid filter", async () => {
      const res = await get("/releases/count?noLinks=maybe");

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "noLinks must be one of only, exclude" });
    });
  });
});
