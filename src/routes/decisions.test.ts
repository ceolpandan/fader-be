import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { Express } from "express";
import { createDb, type Db } from "../db/client";
import { pruneViewedHistory } from "../db/history";
import { blindBuys, fades, history, masterVersions, passes, releases, wantlistItems } from "../db/schema";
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

interface HistoryBody {
  items: { release: { id: number }; viewedAt: string; decision: string | null; decidedAt: string | null }[];
  nextCursor: string | null;
}

describe("Pass, Blind buy and History", () => {
  let dbPath: string;
  let db: Db;
  let queue: DiscogsQueue;
  let app: Express;

  const as = (uid: string) => {
    verifyIdToken.mockResolvedValue({ uid, email: "dp.ceolpan@gmail.com" });
    const auth = (req: request.Test) => req.set("Authorization", "Bearer test-token");
    return {
      get: (url: string) => auth(request(app).get(url)),
      put: (url: string) => auth(request(app).put(url)),
      post: (url: string, body: object) => auth(request(app).post(url)).send(body),
      delete: (url: string) => auth(request(app).delete(url)),
    };
  };
  const me = () => as("test-uid");

  function seedRelease(id: number, masterId: number | null = null) {
    db.insert(releases)
      .values({ id, title: `Release ${id}`, year: 2000, genres: [], styles: [], formats: [], artists: [], masterId, versionCount: 1 })
      .run();
  }

  const rows = (table: typeof passes | typeof blindBuys, uid = "test-uid") =>
    db.select().from(table).all().filter((row) => row.uid === uid).map((row) => row.releaseId).sort((a, b) => a - b);

  async function deck(query = "sort=year"): Promise<number[]> {
    const res = await me().get(`/releases/deck?${query}&limit=100`);
    expect(res.status).toBe(200);
    return (res.body as { items: { id: number }[] }).items.map((item) => item.id);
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
    for (let id = 1; id <= 6; id++) seedRelease(id);
  });

  afterEach(() => {
    queue.stop();
    db.$client.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      fs.rmSync(dbPath + suffix, { force: true });
    }
  });

  describe("Pass", () => {
    it("stores a pass per collector and takes it off again, both idempotent", async () => {
      expect((await me().put("/passes/2")).status).toBe(204);
      expect((await me().put("/passes/2")).status).toBe(204);
      expect((await as("someone-else").put("/passes/3")).status).toBe(204);

      expect(rows(passes)).toEqual([2]);
      expect(rows(passes, "someone-else")).toEqual([3]);

      expect((await me().delete("/passes/2")).status).toBe(204);
      expect((await me().delete("/passes/2")).status).toBe(204);
      expect(rows(passes)).toEqual([]);
      expect(rows(passes, "someone-else")).toEqual([3]);
    });

    it("400s a bad id and 404s a release that is not stored", async () => {
      expect((await me().put("/passes/abc")).status).toBe(400);
      expect((await me().put("/passes/0")).status).toBe(400);
      expect((await me().delete("/passes/-1")).status).toBe(400);
      expect((await me().put("/passes/999")).status).toBe(404);
    });

    it("keeps passed releases out of the deck and its count, for that collector only", async () => {
      await me().put("/passes/2");
      await me().put("/passes/4");

      expect(await deck()).toEqual([1, 3, 5, 6]);
      expect((await me().get("/releases/count")).body).toEqual({ total: 4 });
      expect((await as("someone-else").get("/releases/count")).body).toEqual({ total: 6 });
    });

    it("builds the Revisit deck from the passed releases of the selection, with its count", async () => {
      await me().put("/passes/2");
      await me().put("/passes/4");
      await me().put("/passes/5");
      await me().put("/blind-buys/5");
      await me().put("/passes/5");

      expect(await deck("sort=year&passed=only")).toEqual([2, 4]);
      expect((await me().get("/releases/count?passed=only")).body).toEqual({ total: 2 });
      expect(await deck("passed=only&sort=shuffle&start=0").then((ids) => ids.sort())).toEqual([2, 4]);
    });

    it("refuses another value of passed, and a cursor from the other deck", async () => {
      expect((await me().get("/releases/deck?passed=yes")).status).toBe(400);
      expect((await me().get("/releases/count?passed=all")).status).toBe(400);

      const first = await me().get("/releases/deck?sort=year&limit=1");
      const cursor = (first.body as { nextCursor: string }).nextCursor;
      expect((await me().get(`/releases/deck?sort=year&passed=only&cursor=${cursor}`)).status).toBe(400);
    });

    it("ends when the release, or any version under its master, is faded", async () => {
      seedRelease(10, 50);
      seedRelease(11, 50);
      db.insert(masterVersions).values([{ masterId: 50, releaseId: 10 }, { masterId: 50, releaseId: 11 }]).run();
      await me().put("/passes/1");
      await me().put("/passes/10");
      await me().put("/passes/11");

      expect((await me().post("/fade", { releaseId: 11 })).status).toBe(200);

      expect(rows(passes)).toEqual([1]);
    });
  });

  describe("Blind buy", () => {
    it("stores a mark per collector, ends the pass on it, and takes the mark off again", async () => {
      await me().put("/passes/3");
      expect((await me().put("/blind-buys/3")).status).toBe(204);
      expect(rows(blindBuys)).toEqual([3]);
      expect(rows(passes)).toEqual([]);

      expect((await me().delete("/blind-buys/3")).status).toBe(204);
      expect(rows(blindBuys)).toEqual([]);
    });

    it("keeps marked releases out of the deck and its count", async () => {
      await me().put("/blind-buys/1");

      expect(await deck()).toEqual([2, 3, 4, 5, 6]);
      expect((await me().get("/releases/count")).body).toEqual({ total: 5 });
    });

    it("400s a bad id and 404s a release that is not stored", async () => {
      expect((await me().put("/blind-buys/x")).status).toBe(400);
      expect((await me().put("/blind-buys/999")).status).toBe(404);
    });
  });

  describe("History", () => {
    const list = async (query = "") => {
      const res = await me().get(`/history${query}`);
      expect(res.status).toBe(200);
      return res.body as HistoryBody;
    };
    const view = (releaseId: number, at: Date, uid = "test-uid") =>
      db.insert(history).values({ uid, releaseId, viewedAt: at }).run();
    const day = (n: number) => new Date(Date.UTC(2026, 11, n));

    it("records a card as viewed, once per release, moving the time on a second showing", async () => {
      expect((await me().put("/history/2")).status).toBe(204);
      expect((await me().put("/history/3")).status).toBe(204);
      expect((await me().put("/history/2")).status).toBe(204);

      const body = await list();
      expect(body.items.map((item) => item.release.id).sort()).toEqual([2, 3]);
      expect(body.items.every((item) => item.decision === null && item.decidedAt === null)).toBe(true);
      expect((await me().put("/history/999")).status).toBe(404);
      expect((await me().put("/history/abc")).status).toBe(400);
    });

    it("lists the newest view first, each with the decision it stands under now", async () => {
      seedRelease(10, 50);
      for (let id = 1; id <= 6; id++) view(id, day(id));
      view(10, day(7));
      const decided = day(20);
      db.insert(passes).values([{ uid: "test-uid", releaseId: 1, createdAt: decided }, { uid: "test-uid", releaseId: 2, createdAt: decided }]).run();
      db.insert(blindBuys).values({ uid: "test-uid", releaseId: 3, createdAt: decided }).run();
      db.insert(fades).values([
        { uid: "test-uid", kind: "release", id: 2, createdAt: day(21) },
        { uid: "test-uid", kind: "master", id: 50, createdAt: day(22) },
      ]).run();
      db.insert(wantlistItems)
        .values({ uid: "test-uid", releaseId: 4, masterId: null, title: "T", artists: [], addedAt: day(23) })
        .run();
      // A wantlist add also fades the master; the release still reads as Wantlist.
      db.insert(wantlistItems)
        .values({ uid: "test-uid", releaseId: 10, masterId: 50, title: "T", artists: [], addedAt: day(24) })
        .run();
      view(1, day(1), "someone-else");

      const body = await list();
      expect(body.items.map((item) => [item.release.id, item.decision])).toEqual([
        [10, "wantlist"],
        [6, null],
        [5, null],
        [4, "wantlist"],
        [3, "blind_buy"],
        [2, "faded"],
        [1, "passed"],
      ]);
      expect(body.items[0]!.viewedAt).toBe(day(7).toISOString());
      expect(body.items.find((item) => item.release.id === 2)!.decidedAt).toBe(day(21).toISOString());
      expect(body.items.find((item) => item.release.id === 1)!.decidedAt).toBe(decided.toISOString());
      expect(body.nextCursor).toBeNull();

      const tab = async (decision: string) => (await list(`?decision=${decision}`)).items.map((item) => item.release.id);
      expect(await tab("faded")).toEqual([2]);
      expect(await tab("passed")).toEqual([1]);
      expect(await tab("blind_buy")).toEqual([3]);
      expect(await tab("wantlist")).toEqual([10, 4]);
      expect(await tab("viewed")).toEqual([6, 5]);
      expect(await tab("all")).toHaveLength(7);
    });

    it("pages by cursor", async () => {
      for (let id = 1; id <= 5; id++) view(id, day(1));
      const seen: number[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 5; page++) {
        const body: HistoryBody = await list(`?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
        seen.push(...body.items.map((item) => item.release.id));
        cursor = body.nextCursor;
        if (!cursor) break;
      }
      expect(seen).toEqual([5, 4, 3, 2, 1]);
    });

    it("400s an unknown tab, a bad limit and a bad cursor", async () => {
      expect((await me().get("/history?decision=hidden")).status).toBe(400);
      expect((await me().get("/history?limit=0")).status).toBe(400);
      expect((await me().get("/history?cursor=nonsense")).status).toBe(400);
    });

    it("prunes rows only viewed more than 30 days ago, and keeps those with a decision", () => {
      const now = day(31);
      view(1, day(1));
      view(2, day(1));
      view(3, day(20));
      view(4, day(1), "someone-else");
      db.insert(passes).values({ uid: "test-uid", releaseId: 2, createdAt: day(1) }).run();

      expect(pruneViewedHistory(db, new Date(now.getTime() + 24 * 60 * 60 * 1000))).toBe(2);

      const left = db.select().from(history).all().map((row) => `${row.uid}:${row.releaseId}`).sort();
      expect(left).toEqual(["test-uid:2", "test-uid:3"]);
    });
  });
});
