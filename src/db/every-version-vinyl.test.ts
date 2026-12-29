import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { eq } from "drizzle-orm";
import { createDb, type Db } from "./client";
import { refreshEveryVersionVinyl, refreshReleaseEveryVersionVinyl } from "./every-version-vinyl";
import { releases } from "./schema";

const MASTER = 10;

describe("every version on vinyl", () => {
  let dbPath: string;
  let db: Db;

  const format = (name: string, ...descriptions: string[]) => ({ name, descriptions });

  function seed(
    id: number,
    formats: { name: string; descriptions: string[] }[],
    extra: { masterId?: number | null; missingAt?: Date } = {},
  ) {
    db.insert(releases)
      .values({
        id,
        title: `R${id}`,
        genres: [],
        styles: [],
        formats,
        artists: [],
        masterId: extra.masterId === undefined ? MASTER : extra.masterId,
        missingAt: extra.missingAt,
      })
      .run();
  }

  const flagOf = (id: number) =>
    db.select({ flag: releases.everyVersionVinyl }).from(releases).where(eq(releases.id, id)).get()!.flag;

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `fader-test-${Date.now()}-${Math.random()}.sqlite`);
    db = createDb(dbPath);
    migrate(db, { migrationsFolder: "./drizzle" });
  });

  afterEach(() => {
    db.$client.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
  });

  describe("another version under the master", () => {
    beforeEach(() => seed(1, [format("Vinyl")]));

    it.each([
      ["more vinyl", [format("Vinyl", "Repress")], true],
      ["a vinyl box set", [format("Box Set"), format("Vinyl")], true],
      ["a CD", [format("CD")], false],
      ["a File", [format("File", "FLAC")], false],
      ["a Cassette", [format("Cassette")], false],
      ["a CDr", [format("CDr")], false],
      ["a bundle with a CD", [format("Vinyl"), format("CD")], false],
      ["an unofficial CD", [format("CD", "Unofficial Release")], true],
    ])("%s", (_name, formats, expected) => {
      seed(2, formats);
      refreshEveryVersionVinyl(db.$client);
      expect(flagOf(1)).toBe(expected);
    });

    it("does not count a missing version", () => {
      seed(2, [format("CD")], { missingAt: new Date() });
      refreshEveryVersionVinyl(db.$client);
      expect(flagOf(1)).toBe(true);
    });
  });

  it("goes by its own formats without a master", () => {
    seed(1, [format("Vinyl")], { masterId: null });
    seed(2, [format("CD")], { masterId: null });
    seed(3, [format("Vinyl", "Unofficial Release")], { masterId: null });
    refreshEveryVersionVinyl(db.$client);
    expect([flagOf(1), flagOf(2), flagOf(3)]).toEqual([true, false, true]);
  });

  describe("refreshReleaseEveryVersionVinyl", () => {
    it("brings the whole master up to date", () => {
      seed(1, [format("Vinyl")]);
      refreshEveryVersionVinyl(db.$client);
      seed(2, [format("CD")]);
      refreshReleaseEveryVersionVinyl(db.$client, 2, MASTER);
      expect([flagOf(1), flagOf(2)]).toEqual([false, false]);
    });

    it("brings the previous master up to date after a move", () => {
      seed(1, [format("Vinyl")]);
      seed(2, [format("CD")]);
      refreshEveryVersionVinyl(db.$client);
      db.update(releases).set({ masterId: 20 }).where(eq(releases.id, 2)).run();
      refreshReleaseEveryVersionVinyl(db.$client, 2, MASTER);
      expect(flagOf(1)).toBe(true);
    });

    it("flags a release without a master", () => {
      seed(1, [format("Vinyl")], { masterId: null });
      refreshReleaseEveryVersionVinyl(db.$client, 1, null);
      expect(flagOf(1)).toBe(true);
    });
  });
});
