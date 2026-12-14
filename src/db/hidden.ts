import { sql, type SQL } from "drizzle-orm";
import { hiddenReleases, releases } from "./schema";

/** SQL condition: the release is not hidden for `uid` (in their collection or on their wantlist). One primary-key probe per row. */
export function isNotHiddenFor(uid: string): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM ${hiddenReleases} WHERE ${hiddenReleases.uid} = ${uid} AND ${hiddenReleases.releaseId} = ${releases.id})`;
}
