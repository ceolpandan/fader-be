import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { eq } from "drizzle-orm";
import { createDb, type Db } from "./client";
import { OBTAINABILITY, refreshObtainability, refreshReleaseObtainability } from "./obtainability";
import { releases } from "./schema";

const { digital, reissued, noSign } = OBTAINABILITY;
const MASTER = 10;

describe("obtainability", () => {
  let dbPath: string;
  let db: Db;

  const format = (name: string, ...descriptions: string[]) => ({ name, descriptions });

  function seed(
    id: number,
    formats: { name: string; descriptions: string[] }[],
    extra: { masterId?: number | null; year?: number | null; missingAt?: Date } = {},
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
        year: extra.year === undefined ? 2000 : extra.year,
        missingAt: extra.missingAt,
      })
      .run();
  }

  const levelOf = (id: number) =>
    db.select({ level: releases.obtainability }).from(releases).where(eq(releases.id, id)).get()!.level;

  /** The level of release 1, a 2000 vinyl, next to the other versions seeded. */
  const levelBeside = () => {
    refreshObtainability(db.$client);
    return levelOf(1);
  };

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
      ["a CD", [format("CD")], digital],
      ["a File", [format("File", "FLAC")], digital],
      ["a CD in a bundle", [format("Vinyl"), format("CD")], digital],
      ["a Reissue", [format("Vinyl", "Reissue")], reissued],
      ["a Repress", [format("Vinyl", "Repress")], reissued],
      ["a Remastered one", [format("Vinyl", "Remastered")], reissued],
      ["a reissue in another format", [format("Cassette", "Reissue")], reissued],
      ["a CDr", [format("CDr")], noSign],
      ["a reissued CDr", [format("CDr", "Reissue")], noSign],
      ["an unofficial CD", [format("CD", "Unofficial Release")], noSign],
      ["an unofficial repress", [format("Vinyl", "Repress", "Unofficial Release")], noSign],
      ["a plain vinyl of the same year", [format("Vinyl", '12"')], noSign],
    ])("%s", (_name, formats, expected) => {
      seed(2, formats);

      expect(levelBeside()).toBe(expected);
    });

    it("counts a later vinyl without a tag as reissued", () => {
      seed(2, [format("Vinyl")], { year: 2001 });

      expect(levelBeside()).toBe(reissued);
      expect(levelOf(2)).toBe(noSign);
    });

    it("does not count an earlier vinyl, or a later version that is not vinyl", () => {
      seed(2, [format("Vinyl")], { year: 1999 });
      seed(3, [format("Cassette")], { year: 2001 });

      expect(levelBeside()).toBe(noSign);
    });

    it("needs both years for the later vinyl rule", () => {
      seed(2, [format("Vinyl")], { year: null });

      expect(levelBeside()).toBe(noSign);
      expect(levelOf(2)).toBe(noSign);
    });

    it("ranks a CD above a reissue", () => {
      seed(2, [format("Vinyl", "Reissue")]);
      seed(3, [format("CD")]);

      expect(levelBeside()).toBe(digital);
    });

    it("does not count a missing version", () => {
      seed(2, [format("CD")], { missingAt: new Date() });

      expect(levelBeside()).toBe(noSign);
    });
  });

  it("gives a release no credit for its own formats and tags", () => {
    seed(1, [format("Vinyl", "Reissue", "Remastered"), format("CD")]);
    seed(2, [format("Vinyl")], { year: 1999 });

    refreshObtainability(db.$client);

    expect(levelOf(1)).toBe(noSign);
    expect(levelOf(2)).toBe(digital);
  });

  it("still ranks an unofficial or missing release by its other versions", () => {
    seed(1, [format("Vinyl", "Unofficial Release")]);
    seed(2, [format("Vinyl")], { missingAt: new Date() });
    seed(3, [format("CD")]);

    refreshObtainability(db.$client);

    expect([levelOf(1), levelOf(2)]).toEqual([digital, digital]);
  });

  it("finds no sign for releases without a master, even beside each other", () => {
    seed(1, [format("Vinyl")], { masterId: null });
    seed(2, [format("CD")], { masterId: null });
    db.update(releases).set({ obtainability: digital }).run();

    refreshObtainability(db.$client);

    expect([levelOf(1), levelOf(2)]).toEqual([noSign, noSign]);
  });

  it("keeps versions of different masters apart", () => {
    seed(1, [format("Vinyl")]);
    seed(2, [format("CD")], { masterId: 20 });

    expect(levelBeside()).toBe(noSign);
  });

  describe("refreshReleaseObtainability", () => {
    it("updates every release under the written release's master", () => {
      seed(1, [format("Vinyl")]);
      seed(2, [format("CD")]);

      refreshReleaseObtainability(db.$client, 2, MASTER);

      expect(levelOf(1)).toBe(digital);
    });

    it("updates the master a release left, and the release itself once it has none", () => {
      seed(1, [format("Vinyl")]);
      seed(2, [format("CD")]);
      seed(3, [format("File")]);
      refreshObtainability(db.$client);

      db.update(releases).set({ masterId: null }).where(eq(releases.id, 2)).run();
      db.delete(releases).where(eq(releases.id, 3)).run();
      refreshReleaseObtainability(db.$client, 2, MASTER);

      expect([levelOf(1), levelOf(2)]).toEqual([noSign, noSign]);
    });

    it("leaves other masters alone", () => {
      seed(1, [format("Vinyl")]);
      seed(2, [format("Vinyl")], { masterId: 20 });
      seed(3, [format("CD")], { masterId: 20 });

      refreshReleaseObtainability(db.$client, 1, MASTER);

      expect(levelOf(2)).toBe(noSign);
    });
  });
});
