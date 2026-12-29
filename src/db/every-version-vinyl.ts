import type Database from "better-sqlite3";

/**
 * `releases.every_version_vinyl`: whether the release is on vinyl and nothing else, and so is every
 * other stored version under its master. `everyVersionVinyl` keeps only these releases.
 */

// Box Set and All Media say how a release is packaged, not what the music is on.
const IS_OTHER_MEDIUM = `EXISTS (SELECT 1 FROM json_each(formats) WHERE json_extract(value, '$.name') NOT IN ('Vinyl', 'Box Set', 'All Media'))`;
// Both writers of `formats` store it with JSON.stringify, so a format name is `"name":"Vinyl"`.
const IS_VINYL = `(instr(formats, '"name":"Vinyl"') > 0 AND NOT ${IS_OTHER_MEDIUM})`;
/** A missing or unofficial version does not count against the others. */
const COUNTS = `(missing_at IS NULL AND NOT instr(formats, '"Unofficial Release"') > 0)`;

/** Sets the flag of the releases matching `scope`, which must hold whole masters. Rows already right are not rewritten. */
function flagsUpdate(scope: string): string {
  return `
    WITH versions AS (
      SELECT id, master_id, ${IS_VINYL} AS vinyl, ${COUNTS} AND ${IS_OTHER_MEDIUM} AS against
      FROM releases WHERE ${scope}
    ),
    masters AS (
      SELECT master_id, max(against) AS against FROM versions WHERE master_id IS NOT NULL GROUP BY master_id
    ),
    flags AS (
      SELECT v.id, v.vinyl AND NOT coalesce(m.against, 0) AS flag
      FROM versions v LEFT JOIN masters m ON m.master_id = v.master_id
    )
    UPDATE releases SET every_version_vinyl = flags.flag FROM flags
    WHERE releases.id = flags.id AND releases.every_version_vinyl <> flags.flag`;
}

/**
 * Sets `releases.every_version_vinyl` for the whole catalogue. The importer calls it after the load.
 * Migration `0050` ran the same statement over the releases stored then.
 */
export function refreshEveryVersionVinyl(sqlite: Database.Database): void {
  sqlite.exec(flagsUpdate("true"));
}

/**
 * Brings the flags up to date after one release was written: its formats, master or missing mark
 * count for every release under its master, and under the master it had before
 * (`previousMasterId`), if that changed.
 */
export function refreshReleaseEveryVersionVinyl(
  sqlite: Database.Database,
  releaseId: number,
  previousMasterId: number | null,
): void {
  const row = sqlite.prepare("SELECT master_id AS masterId FROM releases WHERE id = ?").get(releaseId) as
    | { masterId: number | null }
    | undefined;
  if (!row) return;
  if (row.masterId === null) sqlite.prepare(flagsUpdate("id = ?")).run(releaseId);
  const update = sqlite.prepare(flagsUpdate("master_id = ?"));
  for (const masterId of new Set([row.masterId, previousMasterId])) {
    if (masterId !== null) update.run(masterId);
  }
}
