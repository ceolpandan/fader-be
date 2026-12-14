import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { Express } from "express";
import { eq, inArray } from "drizzle-orm";
import { createDb, type Db } from "../db/client";
import { rebuildFilterOptions } from "../db/filter-options";
import { refreshObtainability } from "../db/obtainability";
import { refreshVersionCounts } from "../db/version-counts";
import { fades, releases, userSettings, wantlistItems } from "../db/schema";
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

describe("GET /releases and /releases/filter-options", () => {
  let dbPath: string;
  let db: Db;
  let queue: DiscogsQueue;
  let app: Express;

  const get = (url: string) => request(app).get(url).set("Authorization", "Bearer test-token");

  function seedRelease(
    id: number,
    title: string,
    overrides: Partial<{
      year: number | null;
      country: string | null;
      genres: string[];
      styles: string[];
      formats: { name: string; descriptions: string[] }[];
      artists: { id: number; name: string }[];
      masterId: number | null;
      videos: { src: string; title: string }[];
      tracklist: { position: string; title: string }[];
    }> = {},
  ) {
    db.insert(releases)
      .values({
        id,
        title,
        videos: overrides.videos ?? [],
        tracklist: overrides.tracklist ?? [],
        year: "year" in overrides ? overrides.year : 2000,
        country: overrides.country ?? null,
        genres: overrides.genres ?? [],
        styles: overrides.styles ?? [],
        formats: overrides.formats ?? [],
        labels: [],
        artists: overrides.artists ?? [],
        masterId: overrides.masterId ?? null,
      })
      .run();
  }

  const markEnriched = (...ids: number[]) =>
    db.update(releases).set({ enrichedAt: new Date() }).where(inArray(releases.id, ids)).run();
  const titles = (body: { items: { title: string }[] }) => body.items.map((item) => item.title);
  const format = (name: string) => [{ name, descriptions: [] }];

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

  describe("GET /releases", () => {
    it("lists every release", async () => {
      seedRelease(1, "Alpha", { country: "UK", genres: ["Rock"], artists: [{ id: 7, name: "Band" }] });

      const res = await get("/releases");
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ page: 1, pageSize: 50, total: 1 }));
      expect(res.body).not.toHaveProperty("fadedCount");
      expect(res.body.items).toEqual([
        {
          releaseId: 1,
          title: "Alpha",
          year: 2000,
          country: "UK",
          genres: ["Rock"],
          styles: [],
          formats: [],
          ratingAverage: null,
          ratingCount: null,
          thumb: null,
          artists: [{ id: 7, name: "Band" }],
          labels: [],
          versionCount: 1,
          inWantlist: false,
        },
      ]);
    });

    it("marks the releases on the signed-in user's wantlist, and no one else's", async () => {
      seedRelease(1, "Wanted");
      seedRelease(2, "Not wanted");
      seedRelease(3, "Wanted by someone else");
      db.insert(wantlistItems)
        .values([
          { uid: "test-uid", releaseId: 1, title: "Wanted", artists: [] },
          { uid: "someone-else", releaseId: 3, title: "Wanted by someone else", artists: [] },
        ])
        .run();

      const res = await get("/releases");
      const flags = Object.fromEntries(
        res.body.items.map((item: { title: string; inWantlist: boolean }) => [item.title, item.inWantlist]),
      );
      expect(flags).toEqual({ Wanted: true, "Not wanted": false, "Wanted by someone else": false });
    });

    it("filters by noLinks: only keeps releases without video links, exclude drops them", async () => {
      seedRelease(1, "Linked", { videos: [{ src: "https://youtube.com/x", title: "x" }] });
      seedRelease(2, "Bare");

      expect(titles((await get("/releases?noLinks=only")).body)).toEqual(["Bare"]);
      expect(titles((await get("/releases?noLinks=exclude")).body)).toEqual(["Linked"]);
      expect((await get("/releases?noLinks=maybe")).status).toBe(400);
    });

    it("filters by noYear and noCountry: only keeps releases with no year or no country", async () => {
      seedRelease(1, "Full", { year: 1990, country: "UK" });
      seedRelease(2, "No year", { year: null, country: "UK" });
      seedRelease(3, "No country", { year: 1990, country: null });
      seedRelease(4, "Neither", { year: null, country: null });

      expect(titles((await get("/releases?noYear=true")).body)).toEqual(["Neither", "No year"]);
      expect(titles((await get("/releases?noCountry=true")).body)).toEqual(["Neither", "No country"]);
      expect(titles((await get("/releases?noYear=true&noCountry=true")).body)).toEqual(["Neither", "No country", "No year"]);
      expect(titles((await get("/releases?noYear=true&country=UK")).body)).toEqual(["No year"]);
      // The either-missing pair still ANDs with the other filters.
      expect(titles((await get("/releases?noYear=true&noCountry=true&yearMin=1980")).body)).toEqual(["No country"]);
      expect((await get("/releases?noYear=false")).status).toBe(400);
      expect((await get("/releases?noCountry=1")).status).toBe(400);
    });

    it("filters by noStyles: releases with no styles, joining noYear and noCountry as another way to be missing", async () => {
      const complete = { year: 1990, country: "UK", styles: ["Techno"], genres: ["Electronic"] };
      seedRelease(1, "Full", complete);
      seedRelease(2, "No styles", { ...complete, styles: [] });
      seedRelease(3, "No year", { ...complete, year: null });
      seedRelease(4, "No country", { ...complete, country: null });
      seedRelease(5, "No styles, other genre", { ...complete, styles: [], genres: ["Rock"] });

      expect(titles((await get("/releases?noStyles=true")).body)).toEqual(["No styles", "No styles, other genre"]);
      expect(titles((await get("/releases?noStyles=true&noYear=true")).body)).toEqual(["No styles", "No styles, other genre", "No year"]);
      expect(titles((await get("/releases?noStyles=true&noYear=true&noCountry=true")).body)).toEqual([
        "No country",
        "No styles",
        "No styles, other genre",
        "No year",
      ]);
      // The missing group still ANDs with the other filters.
      expect(titles((await get("/releases?noStyles=true&noYear=true&genre=Electronic")).body)).toEqual(["No styles", "No year"]);
      expect((await get("/releases?noStyles=false")).status).toBe(400);
    });

    it("filters by genre, style, format, country and year", async () => {
      seedRelease(1, "A", { genres: ["Rock"], styles: ["Punk"], formats: format("Vinyl"), country: "UK", year: 1977 });
      seedRelease(2, "B", { genres: ["Jazz"], styles: ["Bop"], formats: format("CD"), country: "US", year: 1999 });
      seedRelease(3, "C", { genres: ["Rock", "Jazz"], styles: ["Fusion"], formats: format("Vinyl"), country: "US", year: 1985 });

      expect(titles((await get("/releases?genre=Jazz")).body)).toEqual(["B", "C"]);
      expect(titles((await get("/releases?excludeGenre=Jazz")).body)).toEqual(["A"]);
      expect(titles((await get("/releases?onlyGenre=Rock")).body)).toEqual(["A"]);
      expect(titles((await get("/releases?style=Punk,Bop")).body)).toEqual(["A", "B"]);
      expect(titles((await get("/releases?format=Vinyl&country=US")).body)).toEqual(["C"]);
      expect(titles((await get("/releases?yearMin=1980&yearMax=1990")).body)).toEqual(["C"]);

      const filtered = await get("/releases?genre=Jazz");
      expect(filtered.body.total).toBe(2);
    });

    it("excludes countries, keeping releases with no country", async () => {
      seedRelease(1, "UK one", { country: "UK" });
      seedRelease(2, "US one", { country: "US" });
      seedRelease(3, "FR one", { country: "FR" });
      seedRelease(4, "No country");

      expect(titles((await get("/releases?excludeCountry=UK")).body)).toEqual(["FR one", "No country", "US one"]);
      expect(titles((await get("/releases?excludeCountry=UK,US")).body)).toEqual(["FR one", "No country"]);
      expect(titles((await get("/releases?country=UK,US&excludeCountry=UK")).body)).toEqual(["US one"]);
    });

    it("filters by haves, wants and wants per have, leaving out releases without them", async () => {
      for (const [id, title] of [[1, "Rare"], [2, "Common"], [3, "Unwanted"], [4, "Nobody"], [5, "Never enriched"]] as const) {
        seedRelease(id, title);
      }
      const counts = (id: number, haveCount: number, wantCount: number) =>
        db.update(releases).set({ haveCount, wantCount }).where(eq(releases.id, id)).run();
      counts(1, 10, 50);
      counts(2, 5000, 6000);
      counts(3, 20, 10);
      counts(4, 0, 4);

      expect(titles((await get("/releases?haveMax=100")).body)).toEqual(["Nobody", "Rare", "Unwanted"]);
      expect(titles((await get("/releases?haveMax=100&wantRatioMin=2")).body)).toEqual(["Nobody", "Rare"]);
      expect(titles((await get("/releases?wantRatioMin=1.1")).body)).toEqual(["Common", "Nobody", "Rare"]);
      expect(titles((await get("/releases?wantMin=40&haveMax=100")).body)).toEqual(["Rare"]);
      expect(titles((await get("/releases?haveMin=10")).body)).toEqual(["Common", "Rare", "Unwanted"]);
      expect(titles((await get("/releases?haveMin=10&haveMax=100")).body)).toEqual(["Rare", "Unwanted"]);
    });

    it("filters by copies for sale and the highest price, leaving out releases without them", async () => {
      for (const [id, title] of [[1, "Cheap"], [2, "Dear"], [3, "None"], [4, "Dollars"], [5, "Never fetched"]] as const) {
        seedRelease(id, title);
      }
      const offer = (id: number, numForSale: number, lowestPrice: number | null, lowestPriceCurrency: string | null) =>
        db.update(releases).set({ numForSale, lowestPrice, lowestPriceCurrency }).where(eq(releases.id, id)).run();
      offer(1, 2, 8.5, "EUR");
      offer(2, 30, 60, "EUR");
      offer(3, 0, null, null);
      offer(4, 5, 4, "USD");

      expect(titles((await get("/releases?minForSale=1")).body)).toEqual(["Cheap", "Dear", "Dollars"]);
      expect(titles((await get("/releases?maxForSale=2")).body)).toEqual(["Cheap", "None"]);
      expect(titles((await get("/releases?maxForSale=0")).body)).toEqual(["None"]);
      expect(titles((await get("/releases?minForSale=2&maxForSale=5")).body)).toEqual(["Cheap", "Dollars"]);
      expect(titles((await get("/releases?maxPrice=10")).body)).toEqual(["Cheap"]);
      expect(titles((await get("/releases?maxPrice=60")).body)).toEqual(["Cheap", "Dear"]);
      expect(titles((await get("/releases?minPrice=10")).body)).toEqual(["Dear"]);
      expect(titles((await get("/releases?minPrice=0")).body)).toEqual(["Cheap", "Dear"]);
      expect(titles((await get("/releases?minPrice=5&maxPrice=10")).body)).toEqual(["Cheap"]);
    });

    it("filters by the minimum number of ratings, leaving out releases without a count", async () => {
      for (const [id, title] of [[1, "Many"], [2, "Few"], [3, "Never enriched"]] as const) {
        seedRelease(id, title);
      }
      db.update(releases).set({ ratingCount: 120 }).where(eq(releases.id, 1)).run();
      db.update(releases).set({ ratingCount: 3 }).where(eq(releases.id, 2)).run();

      expect(titles((await get("/releases?ratingCountMin=10")).body)).toEqual(["Many"]);
      expect(titles((await get("/releases?ratingCountMin=3")).body)).toEqual(["Few", "Many"]);
    });

    it("filters by the minimum average rating, alongside the number of ratings", async () => {
      for (const [id, title] of [[1, "Loved"], [2, "Meh"], [3, "Loved but few"], [4, "Never enriched"]] as const) {
        seedRelease(id, title);
      }
      const rate = (id: number, ratingAverage: number, ratingCount: number) =>
        db.update(releases).set({ ratingAverage, ratingCount }).where(eq(releases.id, id)).run();
      rate(1, 4.5, 50);
      rate(2, 2.9, 80);
      rate(3, 4.8, 2);

      expect(titles((await get("/releases?ratingMin=3.5")).body)).toEqual(["Loved", "Loved but few"]);
      expect(titles((await get("/releases?ratingMin=3.5&ratingCountMin=10")).body)).toEqual(["Loved"]);
    });

    it("searches the title and the artist names: every word must match, in any case", async () => {
      seedRelease(1, "Selected Ambient Works", { artists: [{ id: 1, name: "Aphex Twin" }] });
      seedRelease(2, "Drukqs", { artists: [{ id: 1, name: "Aphex Twin" }] });
      seedRelease(3, "Twin Peaks", { artists: [{ id: 2, name: "Angelo Badalamenti" }] });
      seedRelease(4, "Name", { artists: [{ id: 3, name: "Someone" }] });

      expect(titles((await get("/releases?q=aphex")).body)).toEqual(["Drukqs", "Selected Ambient Works"]);
      expect(titles((await get("/releases?q=twin ambient")).body)).toEqual(["Selected Ambient Works"]);
      expect(titles((await get("/releases?q=TWIN")).body)).toEqual(["Drukqs", "Selected Ambient Works", "Twin Peaks"]);
      // The JSON keys of the stored artists are not searchable.
      expect(titles((await get("/releases?q=id")).body)).toEqual([]);
      expect(titles((await get("/releases?q=50%25")).body)).toEqual([]);
      expect(titles((await get("/releases?q=%20")).body)).toHaveLength(4);
      expect((await get(`/releases?q=${"a".repeat(201)}`)).status).toBe(400);
    });

    it("ignores an enriched parameter from an older client", async () => {
      seedRelease(1, "Enriched");
      seedRelease(2, "Never");
      markEnriched(1);

      const res = await get("/releases?enriched=only");
      expect(res.status).toBe(200);
      expect(titles(res.body)).toEqual(["Enriched", "Never"]);
      expect(res.body.enrichedCount).toBeUndefined();
    });

    it("sorts, with the descending prefix", async () => {
      seedRelease(1, "B", { year: 1990 });
      seedRelease(2, "A", { year: 2000 });
      seedRelease(3, "C", { year: 1980 });

      expect(titles((await get("/releases")).body)).toEqual(["A", "B", "C"]);
      expect(titles((await get("/releases?sort=-title")).body)).toEqual(["C", "B", "A"]);
      expect(titles((await get("/releases?sort=year")).body)).toEqual(["C", "B", "A"]);
      expect((await get("/releases?sort=nonsense")).status).toBe(400);
    });

    it("sorts by rating, with releases that were never enriched last either way", async () => {
      seedRelease(1, "Low");
      seedRelease(2, "Never");
      seedRelease(3, "High");
      db.update(releases).set({ ratingAverage: 2.5, ratingCount: 10 }).where(eq(releases.id, 1)).run();
      db.update(releases).set({ ratingAverage: 4.5, ratingCount: 99 }).where(eq(releases.id, 3)).run();

      expect(titles((await get("/releases?sort=-rating")).body)).toEqual(["High", "Low", "Never"]);
      expect(titles((await get("/releases?sort=rating")).body)).toEqual(["Low", "High", "Never"]);
      const first = (await get("/releases?sort=-rating")).body.items[0];
      expect(first).toMatchObject({ ratingAverage: 4.5, ratingCount: 99 });
    });

    it("sorts by track count, with releases that have no tracklist last", async () => {
      const track = (n: number) => ({ position: String(n), title: `T${n}` });
      seedRelease(1, "Two", { tracklist: [track(1), track(2)] });
      seedRelease(2, "None");
      seedRelease(3, "Five", { tracklist: [1, 2, 3, 4, 5].map(track) });

      expect(titles((await get("/releases?sort=tracks")).body)).toEqual(["Two", "Five", "None"]);
      expect(titles((await get("/releases?sort=-tracks")).body)).toEqual(["Five", "Two", "None"]);
    });

    it("sorts by rarity: most wanted per have first, leaving the unranked last", async () => {
      for (const [id, title] of [[1, "Rare"], [2, "Common"], [3, "Unwanted"], [4, "Nobody"], [5, "Never enriched"], [6, "Rarer"]] as const) {
        seedRelease(id, title);
      }
      const counts = (id: number, haveCount: number, wantCount: number) =>
        db.update(releases).set({ haveCount, wantCount }).where(eq(releases.id, id)).run();
      counts(1, 10, 50); // 5
      counts(2, 5000, 6000); // over the ceiling
      counts(3, 20, 10); // 0.5
      counts(4, 0, 4); // 4
      counts(6, 20, 100); // 5, more wanted than Rare

      const body = (await get("/releases?sort=-rarity")).body;
      expect(titles(body)).toEqual(["Rarer", "Rare", "Nobody", "Unwanted", "Common", "Never enriched"]);

      db.insert(userSettings).values({ uid: "test-uid", rarityHaveMax: 10, updatedAt: new Date() }).run();
      expect(titles((await get("/releases?sort=-rarity")).body)).toEqual([
        "Rare",
        "Nobody",
        // Over the ceiling: unranked, but still in ratio order among themselves.
        "Rarer",
        "Common",
        "Unwanted",
        "Never enriched",
      ]);
    });

    it("has no ascending rarity sort", async () => {
      expect((await get("/releases?sort=rarity")).status).toBe(400);
    });

    it("sorts by style count, fewest first, with no descending order", async () => {
      seedRelease(1, "Three", { styles: ["A", "B", "C"] });
      seedRelease(2, "One", { styles: ["A"] });
      seedRelease(3, "Two B", { styles: ["A", "B"] });
      seedRelease(4, "Two A", { styles: ["C", "D"] });

      expect(titles((await get("/releases?sort=styles")).body)).toEqual(["One", "Two A", "Two B", "Three"]);
      expect((await get("/releases?sort=-styles")).status).toBe(400);
    });

    it("sorts by version count, counting the releases under the same master (1 without one)", async () => {
      seedRelease(1, "Solo");
      seedRelease(2, "Pair A", { masterId: 20 });
      seedRelease(3, "Pair B", { masterId: 20 });
      seedRelease(4, "Trio A", { masterId: 30 });
      seedRelease(5, "Trio B", { masterId: 30 });
      seedRelease(6, "Trio C", { masterId: 30 });
      refreshVersionCounts(db.$client);

      const most = await get("/releases?sort=-versions");
      expect(titles(most.body)).toEqual(["Trio A", "Trio B", "Trio C", "Pair A", "Pair B", "Solo"]);
      expect(most.body.items.map((item: { versionCount: number }) => item.versionCount)).toEqual([3, 3, 3, 2, 2, 1]);
      expect(titles((await get("/releases?sort=versions")).body)).toEqual([
        "Solo",
        "Pair A",
        "Pair B",
        "Trio A",
        "Trio B",
        "Trio C",
      ]);
    });

    it("filters by version count, both ends included", async () => {
      seedRelease(1, "Solo");
      seedRelease(2, "Pair A", { masterId: 20 });
      seedRelease(3, "Pair B", { masterId: 20 });
      seedRelease(4, "Trio A", { masterId: 30 });
      seedRelease(5, "Trio B", { masterId: 30 });
      seedRelease(6, "Trio C", { masterId: 30 });
      refreshVersionCounts(db.$client);

      expect(titles((await get("/releases?maxVersions=1")).body)).toEqual(["Solo"]);
      expect(titles((await get("/releases?minVersions=3")).body)).toEqual(["Trio A", "Trio B", "Trio C"]);
      expect(titles((await get("/releases?minVersions=2&maxVersions=2")).body)).toEqual(["Pair A", "Pair B"]);
      expect(titles((await get("/releases?maxVersions=0")).body)).toEqual([]);
    });

    it("refreshes version counts after releases are removed", () => {
      seedRelease(1, "A", { masterId: 5 });
      seedRelease(2, "B", { masterId: 5 });
      refreshVersionCounts(db.$client);
      db.delete(releases).where(eq(releases.id, 2)).run();
      refreshVersionCounts(db.$client);

      expect(db.select({ n: releases.versionCount }).from(releases).where(eq(releases.id, 1)).get()).toEqual({ n: 1 });
    });

    describe("obtainableFirst", () => {
      const vinyl = format("Vinyl");

      /**
       * Vinyl on every level, titled so the title order runs against the level order. "Z repress"
       * (1999) lifts "B reissued" by its tag, and is lifted by it as the later vinyl.
       */
      function seedLevels() {
        seedRelease(1, "A no sign", { formats: vinyl, masterId: 10 });
        seedRelease(2, "B reissued", { formats: vinyl, masterId: 20 });
        seedRelease(3, "C digital", { formats: vinyl, masterId: 30 });
        seedRelease(4, "D no master", { formats: vinyl });
        seedRelease(5, "E digital", { formats: vinyl, masterId: 30, year: 1999 });
        seedRelease(6, "Z repress", { formats: [{ name: "Vinyl", descriptions: ["Repress"] }], masterId: 20, year: 1999 });
        seedRelease(7, "Z the CD", { formats: format("CD"), masterId: 30 });
        refreshObtainability(db.$client);
      }

      it("lists digital first, then reissued, then the rest, each in the chosen sort", async () => {
        seedLevels();

        expect(titles((await get("/releases?obtainableFirst=true")).body)).toEqual([
          "C digital",
          "E digital",
          "B reissued",
          "Z repress",
          "A no sign",
          "D no master",
        ]);
        expect(titles((await get("/releases?obtainableFirst=true&sort=-title")).body)).toEqual([
          "E digital",
          "C digital",
          "Z repress",
          "B reissued",
          "D no master",
          "A no sign",
        ]);
      });

      it("keeps the levels ahead of the rarity and styles sorts too", async () => {
        seedLevels();

        for (const sort of ["-rarity", "styles", "-rating"]) {
          expect(titles((await get(`/releases?obtainableFirst=true&sort=${sort}`)).body).slice(0, 3)).toEqual([
            "C digital",
            "E digital",
            "B reissued",
          ]);
        }
      });

      it("keeps only releases with a vinyl format, bundles included, beside the other filters", async () => {
        seedRelease(1, "Vinyl", { formats: vinyl, year: 2001 });
        seedRelease(2, "Bundle", { formats: [...format("CD"), ...vinyl], year: 2001 });
        seedRelease(3, "CD only", { formats: format("CD"), year: 2001 });
        seedRelease(4, "Old vinyl", { formats: vinyl, year: 1990 });

        const res = await get("/releases?obtainableFirst=true&yearMin=2000");

        expect(titles(res.body)).toEqual(["Bundle", "Vinyl"]);
        expect(res.body.total).toBe(2);
      });

      it("leaves the list as it was when not asked for", async () => {
        seedLevels();

        expect(titles((await get("/releases")).body)).toEqual([
          "A no sign",
          "B reissued",
          "C digital",
          "D no master",
          "E digital",
          "Z repress",
          "Z the CD",
        ]);
      });
    });

    it("filters by track count, with 7+ meaning seven or more", async () => {
      const tracks = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ position: String(i + 1), title: `T${i + 1}` }));
      seedRelease(1, "One", { tracklist: tracks(1) });
      seedRelease(2, "Three", { tracklist: tracks(3) });
      seedRelease(3, "Seven", { tracklist: tracks(7) });
      seedRelease(4, "Twelve", { tracklist: tracks(12) });

      expect(titles((await get("/releases?tracks=3")).body)).toEqual(["Three"]);
      expect(titles((await get("/releases?tracks=1,7%2B")).body)).toEqual(["One", "Seven", "Twelve"]);
      expect((await get("/releases?tracks=8")).status).toBe(400);
    });

    it("pages the results", async () => {
      for (let i = 1; i <= 5; i++) seedRelease(i, `R${i}`);

      const res = await get("/releases?page=2&pageSize=2");
      expect(titles(res.body)).toEqual(["R3", "R4"]);
      expect(res.body).toMatchObject({ page: 2, pageSize: 2, total: 5 });
    });

    it("leaves out faded releases, directly or through their master", async () => {
      seedRelease(1, "Kept");
      seedRelease(2, "Faded release");
      seedRelease(3, "Faded by master", { masterId: 30 });
      const now = new Date();
      db.insert(fades)
        .values([
          { uid: "test-uid", kind: "release", id: 2, createdAt: now },
          { uid: "test-uid", kind: "master", id: 30, createdAt: now },
          { uid: "someone-else", kind: "release", id: 1, createdAt: now },
        ])
        .run();

      const res = await get("/releases");
      expect(titles(res.body)).toEqual(["Kept"]);
      expect(res.body).toMatchObject({ total: 1 });
    });

    it("hides releases an enrichment run found missing from the list and every count", async () => {
      seedRelease(1, "Kept");
      seedRelease(2, "Missing");
      seedRelease(3, "Missing and faded");
      const now = new Date();
      db.update(releases).set({ missingAt: now }).where(inArray(releases.id, [2, 3])).run();
      db.insert(fades).values({ uid: "test-uid", kind: "release", id: 3, createdAt: now }).run();

      const res = await get("/releases");

      expect(titles(res.body)).toEqual(["Kept"]);
      expect(res.body).toMatchObject({ total: 1 });
    });

    it("shows a release again once it is no longer missing", async () => {
      seedRelease(1, "Back");
      db.update(releases).set({ missingAt: new Date() }).run();
      expect(titles((await get("/releases")).body)).toEqual([]);

      db.update(releases).set({ missingAt: null }).run();

      expect(titles((await get("/releases")).body)).toEqual(["Back"]);
    });

    it.each([
      ["page=0", "page must be a positive integer"],
      ["page=x", "page must be a positive integer"],
      ["pageSize=0", "pageSize must be a positive integer"],
      ["yearMin=abc", "yearMin must be an integer"],
      ["yearMax=1.5", "yearMax must be an integer"],
      ["ratingCountMin=-1", "ratingCountMin must be a non-negative integer"],
      ["ratingMin=6", "ratingMin must be a number from 0 to 5"],
      ["haveMin=-1", "haveMin must be a non-negative integer"],
      ["haveMax=-1","haveMax must be a non-negative integer"],
      ["wantMin=x", "wantMin must be a non-negative integer"],
      ["wantRatioMin=0", "wantRatioMin must be a positive number"],
      ["minForSale=-1", "minForSale must be a non-negative integer"],
      ["maxForSale=1.5", "maxForSale must be a non-negative integer"],
      ["minForSale=5&maxForSale=2", "minForSale cannot be above maxForSale"],
      ["maxPrice=-1", "maxPrice must be a number of 0 or more"],
      ["maxPrice=x", "maxPrice must be a number of 0 or more"],
      ["minPrice=-1", "minPrice must be a number of 0 or more"],
      ["minPrice=x", "minPrice must be a number of 0 or more"],
      ["minPrice=9&maxPrice=3", "minPrice cannot be above maxPrice"],
      ["minVersions=-1", "minVersions must be a non-negative integer"],
      ["maxVersions=1.5", "maxVersions must be a non-negative integer"],
      ["minVersions=5&maxVersions=2", "minVersions cannot be above maxVersions"],
      ["obtainableFirst=false", "obtainableFirst must be true"],
      ["sort=bogus", "sort must be one of"],
    ])("400s on %s", async (query, message) => {
      const res = await get(`/releases?${query}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toContain(message);
    });

    it("still serves GET /releases/:id", async () => {
      seedRelease(5, "Stored");
      const res = await get("/releases/5");
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(5);
    });
  });

  describe("styleCombo", () => {
    function seedStyled() {
      seedRelease(1, "Minimal Electro", { styles: ["Minimal", "Electro"] });
      seedRelease(2, "Minimal Ambient", { styles: ["Minimal", "Ambient", "Dub"] });
      seedRelease(3, "Minimal only", { styles: ["Minimal"] });
      seedRelease(4, "Electro Ambient", { styles: ["Electro", "Ambient"] });
      seedRelease(5, "Untagged");
    }

    it("keeps releases that have every style of a combination", async () => {
      seedStyled();
      const res = await get("/releases?styleCombo=Minimal,Electro&sort=title");
      expect(titles(res.body)).toEqual(["Minimal Electro"]);
      expect(res.body.total).toBe(1);
    });

    it("keeps releases matching any of several combinations", async () => {
      seedStyled();
      const res = await get("/releases?styleCombo=Minimal,Electro&styleCombo=Minimal,Ambient&sort=title");
      expect(titles(res.body)).toEqual(["Minimal Ambient", "Minimal Electro"]);
      expect(res.body.total).toBe(2);
    });

    it("treats a one-style combination as a plain include", async () => {
      seedStyled();
      const res = await get("/releases?styleCombo=Dub");
      expect(titles(res.body)).toEqual(["Minimal Ambient"]);
    });

    it("ORs the included styles with the include combinations", async () => {
      seedStyled();
      const res = await get("/releases?style=Electro&styleCombo=Minimal,Ambient&sort=title");
      expect(titles(res.body)).toEqual(["Electro Ambient", "Minimal Ambient", "Minimal Electro"]);
    });

    it("drops empty combinations and dedupes identical ones in any order", async () => {
      seedStyled();
      const res = await get("/releases?styleCombo=&styleCombo=Electro,Minimal&styleCombo=Minimal,Electro");
      expect(titles(res.body)).toEqual(["Minimal Electro"]);
      expect((await get("/releases?styleCombo=")).body.total).toBe(5);
    });

    it("onlyStyleCombo keeps releases with exactly those styles and no others", async () => {
      seedStyled();
      expect(titles((await get("/releases?onlyStyleCombo=Minimal,Electro")).body)).toEqual(["Minimal Electro"]);
      expect(titles((await get("/releases?onlyStyleCombo=Minimal,Ambient")).body)).toEqual([]);
      expect(titles((await get("/releases?onlyStyleCombo=Minimal&onlyStyleCombo=Electro,Ambient&sort=title")).body)).toEqual([
        "Electro Ambient",
        "Minimal only",
      ]);
    });

    it("excludeStyleCombo drops releases that have every style of it, keeping those with only some", async () => {
      seedStyled();
      const res = await get("/releases?excludeStyleCombo=Minimal,Electro&sort=title");
      expect(titles(res.body)).toEqual(["Electro Ambient", "Minimal Ambient", "Minimal only", "Untagged"]);
      const several = await get("/releases?excludeStyleCombo=Minimal,Electro&excludeStyleCombo=Minimal,Ambient&sort=title");
      expect(titles(several.body)).toEqual(["Electro Ambient", "Minimal only", "Untagged"]);
      expect(several.body.total).toBe(3);
    });

    it("ANDs the include, only and exclude combinations", async () => {
      seedStyled();
      const res = await get("/releases?styleCombo=Minimal&excludeStyleCombo=Minimal,Electro&sort=title");
      expect(titles(res.body)).toEqual(["Minimal Ambient", "Minimal only"]);
    });

    it("narrows on top of the other filters", async () => {
      seedStyled();
      const res = await get("/releases?styleCombo=Minimal,Ambient&styleCombo=Electro,Ambient&excludeStyle=Dub");
      expect(titles(res.body)).toEqual(["Electro Ambient"]);
    });
  });

  describe("genreCombo", () => {
    function seedGenres() {
      seedRelease(1, "Electronic Jazz", { genres: ["Electronic", "Jazz"] });
      seedRelease(2, "Electronic Jazz Rock", { genres: ["Electronic", "Jazz", "Rock"], styles: ["Dub"] });
      seedRelease(3, "Electronic only", { genres: ["Electronic"], styles: ["Dub"] });
      seedRelease(4, "Jazz Rock", { genres: ["Jazz", "Rock"] });
      seedRelease(5, "Untagged");
    }

    it("keeps releases that have every genre of a combination", async () => {
      seedGenres();
      const res = await get("/releases?genreCombo=Electronic,Jazz&sort=title");
      expect(titles(res.body)).toEqual(["Electronic Jazz", "Electronic Jazz Rock"]);
      expect(res.body.total).toBe(2);
    });

    it("keeps releases matching any of several combinations or included genres", async () => {
      seedGenres();
      const several = await get("/releases?genreCombo=Electronic,Jazz&genreCombo=Jazz,Rock&sort=title");
      expect(titles(several.body)).toEqual(["Electronic Jazz", "Electronic Jazz Rock", "Jazz Rock"]);
      const withGenre = await get("/releases?genre=Rock&genreCombo=Electronic,Jazz&sort=title");
      expect(titles(withGenre.body)).toEqual(["Electronic Jazz", "Electronic Jazz Rock", "Jazz Rock"]);
    });

    it("onlyGenreCombo keeps releases with exactly those genres and no others", async () => {
      seedGenres();
      const res = await get("/releases?onlyGenreCombo=Jazz,Electronic");
      expect(titles(res.body)).toEqual(["Electronic Jazz"]);
    });

    it("excludeGenreCombo drops releases that have every genre of it, keeping those with only some", async () => {
      seedGenres();
      const res = await get("/releases?excludeGenreCombo=Electronic,Jazz&sort=title");
      expect(titles(res.body)).toEqual(["Electronic only", "Jazz Rock", "Untagged"]);
      expect(res.body.total).toBe(3);
    });

    it("ANDs with the style combinations", async () => {
      seedGenres();
      const res = await get("/releases?genreCombo=Electronic,Jazz&styleCombo=Dub");
      expect(titles(res.body)).toEqual(["Electronic Jazz Rock"]);
    });
  });

  describe("GET /releases/filter-options", () => {
    it("lists the values of each category, most common first, whatever the filters or fades", async () => {
      seedRelease(1, "R1", { country: "UK", genres: ["Rock", "Pop"], styles: ["Prog Rock"], formats: format("Vinyl") });
      seedRelease(2, "R2", { country: "US", genres: ["Rock"], styles: ["Indie Rock", "Prog Rock"], formats: format("Vinyl") });
      seedRelease(3, "Faded", { country: "UK", genres: ["Jazz"], styles: ["Bop"], formats: format("Cassette") });
      db.insert(fades).values({ uid: "test-uid", kind: "release", id: 3, createdAt: new Date() }).run();
      rebuildFilterOptions(db.$client);

      const res = await get("/releases/filter-options");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        genres: ["Rock", "Jazz", "Pop"],
        styles: ["Prog Rock", "Bop", "Indie Rock"],
        formats: ["Vinyl", "Cassette"],
        countries: ["UK", "US"],
      });
    });

    it("returns empty arrays when there are no options", async () => {
      const res = await get("/releases/filter-options");
      expect(res.body).toEqual({ genres: [], styles: [], formats: [], countries: [] });
    });

    it("serves the same lists with enriched=only, whatever is enriched", async () => {
      seedRelease(1, "R1", { country: "UK", genres: ["Rock"], styles: ["Prog Rock"], formats: format("Vinyl") });
      seedRelease(2, "Never", { country: "FR", genres: ["Jazz"], styles: ["Bop"], formats: format("Cassette") });
      markEnriched(1);
      rebuildFilterOptions(db.$client);

      const all = await get("/releases/filter-options");
      const enriched = await get("/releases/filter-options?enriched=only");
      expect(enriched.status).toBe(200);
      expect(enriched.body).toEqual(all.body);
      expect(enriched.body.genres).toEqual(expect.arrayContaining(["Rock", "Jazz"]));
    });

  });
});
