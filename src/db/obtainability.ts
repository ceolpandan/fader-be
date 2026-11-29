import type Database from "better-sqlite3";

/**
 * `releases.obtainability`: how likely the music of a release can be had without buying that
 * pressing, judged by the other versions under its master. The lower, the likelier, which is the
 * order `obtainableFirst` lists them in. See `docs/adr/0013-obtainability.md`.
 */
export const OBTAINABILITY = {
  /** Another version is on CD or File. */
  digital: 0,
  /** Another version is a reissue, repress or remaster, or a later vinyl. */
  reissued: 1,
  /** Nothing found, which is not proof there is nothing: also every release without a master. */
  noSign: 2,
} as const;

// Both writers of `formats` store it with JSON.stringify, so a format name is `"name":"CD"` and a
// description is a whole quoted string.
const hasFormat = (name: string) => `instr(formats, '"name":"${name}"') > 0`;
const hasDescription = (description: string) => `instr(formats, '"${description}"') > 0`;

const IS_DIGITAL = `(${hasFormat("CD")} OR ${hasFormat("File")})`;
const IS_TAGGED = `(${["Reissue", "Repress", "Remastered"].map(hasDescription).join(" OR ")})`;

/**
 * Sets the level of the releases that have a master and match `scope`. Missing and unofficial
 * releases get a level like any other but count for no one, and CDr versions count for nothing.
 * A release counts for the others only, so its own contribution is taken off the master's totals
 * (the later-vinyl rule needs no such care: nothing is later than itself). Rows already right are
 * not rewritten.
 */
function levelsUpdate(scope: string): string {
  return `
    WITH versions AS (
      SELECT id, master_id, year,
        eligible AND ${IS_DIGITAL} AS digital,
        eligible AND NOT ${hasFormat("CDr")} AND ${IS_TAGGED} AS tagged,
        CASE WHEN eligible AND NOT ${hasFormat("CDr")} AND ${hasFormat("Vinyl")} THEN year END AS vinyl_year
      FROM (
        SELECT id, master_id, year, formats,
          missing_at IS NULL AND NOT ${hasDescription("Unofficial Release")} AS eligible
        FROM releases WHERE ${scope}
      )
    ),
    masters AS (
      SELECT master_id, sum(digital) AS digital, sum(tagged) AS tagged, max(vinyl_year) AS latest_vinyl_year
      FROM versions GROUP BY master_id
    ),
    levels AS (
      SELECT v.id,
        CASE
          WHEN m.digital > v.digital THEN ${OBTAINABILITY.digital}
          WHEN m.tagged > v.tagged OR v.year < m.latest_vinyl_year THEN ${OBTAINABILITY.reissued}
          ELSE ${OBTAINABILITY.noSign}
        END AS level
      FROM versions v JOIN masters m ON m.master_id = v.master_id
    )
    UPDATE releases SET obtainability = levels.level FROM levels
    WHERE releases.id = levels.id AND releases.obtainability <> levels.level`;
}

/**
 * Sets `releases.obtainability` for the whole catalogue. The importer calls it after the load.
 * Migration `0046` ran the same statements over the releases stored then.
 */
export function refreshObtainability(sqlite: Database.Database): void {
  sqlite.transaction(() => {
    sqlite.exec(
      `UPDATE releases SET obtainability = ${OBTAINABILITY.noSign}
       WHERE master_id IS NULL AND obtainability <> ${OBTAINABILITY.noSign}`,
    );
    sqlite.exec(levelsUpdate("master_id IS NOT NULL"));
  })();
}

/**
 * Brings the levels up to date after one release was written: its formats, year, master or
 * missing mark change what every release under its master is ranked by, and under the master it
 * had before (`previousMasterId`), if that changed.
 */
export function refreshReleaseObtainability(
  sqlite: Database.Database,
  releaseId: number,
  previousMasterId: number | null,
): void {
  const row = sqlite.prepare("SELECT master_id AS masterId FROM releases WHERE id = ?").get(releaseId) as
    | { masterId: number | null }
    | undefined;
  if (!row) return;
  if (row.masterId === null) {
    sqlite.prepare("UPDATE releases SET obtainability = ? WHERE id = ?").run(OBTAINABILITY.noSign, releaseId);
  }
  const update = sqlite.prepare(levelsUpdate("master_id = ?"));
  for (const masterId of new Set([row.masterId, previousMasterId])) {
    if (masterId !== null) update.run(masterId);
  }
}
