import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { createDb, type Db } from "../db/client";
import { fades, releases, scrapeReleases, scrapes } from "../db/schema";
import { countDeck, readDeck } from "./deck";

const UID = "u1";
const RARITY_HAVE_MAX = 50;

describe("deck reads", () => {
  let dbPath: string;
  let db: Db;

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `fader-deck-${Date.now()}-${Math.random()}.sqlite`);
    db = createDb(dbPath);
    migrate(db, { migrationsFolder: "./drizzle" });
    // 60 releases; every 7th is Dub Techno, every 3rd from Japan, a few without a year, a rating or counts.
    db.insert(releases)
      .values(
        Array.from({ length: 60 }, (_, i) => {
          const id = i + 1;
          return {
            id,
            title: `Release ${id}`,
            year: id % 11 === 0 ? null : 1980 + (id % 25),
            country: id % 3 === 0 ? "Japan" : "UK",
            genres: ["Electronic"],
            styles: id % 7 === 0 ? ["Dub Techno"] : ["House"],
            formats: [{ name: "Vinyl", descriptions: [] }],
            artists: [],
            versionCount: 1 + (id % 4),
            ratingAverage: id % 5 === 0 ? null : (id % 9) / 2,
            haveCount: id % 6 === 0 ? null : id % 13,
            wantCount: id % 6 === 0 ? null : id % 17,
            obtainability: id % 3,
          };
        }),
      )
      .run();
    // The side tables are filled by triggers on insert, so the style and format filters see them.
    db.insert(scrapes).values({ id: 1, uid: UID, name: "shop", createdAt: new Date() }).run();
    db.insert(scrapeReleases)
      .values([5, 14, 21, 33, 47].map((releaseId) => ({ scrapeId: 1, releaseId })))
      .run();
    db.insert(fades).values({ uid: UID, kind: "release", id: 28, createdAt: new Date() }).run();
  });

  afterEach(() => {
    db.$client.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
  });

  /** Every release of the deck, `limit` at a time, with the given window. */
  function readAll(
    query: Record<string, string>,
    window: number,
    { limit = 2, leads = true }: { limit?: number; leads?: boolean } = {},
  ): { ids: number[]; narrow: boolean[] } {
    const ids: number[] = [];
    const narrow: boolean[] = [];
    let cursor: string | undefined;
    for (let batch = 0; batch < 100; batch++) {
      const result = readDeck(db, { ...query, limit: String(limit), ...(cursor ? { cursor } : {}) }, UID, RARITY_HAVE_MAX, { window, leads });
      if ("error" in result) throw new Error(result.error);
      ids.push(...result.deck.items.map((item) => item.id));
      if (!result.deck.nextCursor) return { ids, narrow };
      cursor = result.deck.nextCursor;
      narrow.push(JSON.parse(Buffer.from(cursor, "base64url").toString()).narrow);
    }
    throw new Error("the deck never ended");
  }

  it.each([
    ["Dub Techno, shuffle", { style: "Dub Techno", start: "2000000000" }],
    ["Dub Techno, year newest", { style: "Dub Techno", sort: "-year" }],
    ["Dub Techno, year oldest", { style: "Dub Techno", sort: "year" }],
    ["Dub Techno, rating", { style: "Dub Techno", sort: "-rating" }],
    ["Dub Techno, rarest", { style: "Dub Techno", sort: "-rarity" }],
    ["Dub Techno, most versions", { style: "Dub Techno", sort: "-versions" }],
    ["Dub Techno, obtainable first", { style: "Dub Techno", sort: "year", obtainableFirst: "true" }],
    ["Japan, shuffle", { country: "Japan", start: "100" }],
    ["scrape, shuffle", { scrape: "1", start: "3000000000" }],
    ["Japan and Dub Techno", { country: "Japan", style: "Dub Techno", sort: "-year" }],
  ])("lists the same deck when %s turns out narrow", (_, query) => {
    const walked = readAll(query, 10_000, { leads: false });
    const led = readAll(query, 3);
    const ledAtOnce = readAll(query, 10_000);

    expect(walked.ids.length).toBeGreaterThan(0);
    expect(walked.ids).not.toContain(28);
    expect(new Set(walked.ids).size).toBe(walked.ids.length);
    expect(led.ids).toEqual(walked.ids);
    expect(ledAtOnce.ids).toEqual(walked.ids);
    expect(walked.narrow.every((n) => !n)).toBe(true);
  });

  it("marks the cursor narrow once the window runs out, and keeps reading led by the filters", () => {
    const led = readAll({ style: "Dub Techno", sort: "year" }, 3);

    expect(led.narrow.length).toBeGreaterThan(0);
    expect(led.narrow.every((n) => n)).toBe(true);
  });

  it("starts from the lead at once when it lists no more releases than a window", () => {
    const query = { scrape: "1", sort: "year" };

    expect(readAll(query, 5).narrow).toEqual([true, true]);
    expect(readAll(query, 4).narrow[0]).toBe(true);
    expect(readAll(query, 4).ids).toEqual(readAll(query, 10_000, { leads: false }).ids);
  });

  it("walks on without a window when no filter can lead", () => {
    const query = { yearMin: "1995", sort: "-rating" };

    expect(readAll(query, 3).ids).toEqual(readAll(query, 10_000).ids);
  });

  it("counts the same whether a filter leads the count or not", () => {
    const count = (query: Record<string, string>) => {
      const result = countDeck(db, query, UID, RARITY_HAVE_MAX);
      if ("error" in result) throw new Error(result.error);
      return result.count.total;
    };

    expect(count({ style: "Dub Techno" })).toBe(readAll({ style: "Dub Techno" }, 10_000, { leads: false }).ids.length);
    expect(count({ style: "Dub Techno", country: "Japan" })).toBe(2);
    expect(count({})).toBe(59);
  });
});
