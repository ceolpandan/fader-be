import type { Db } from "../db/client";
import { previewRun, type RunPreview, type RunScopeError } from "../enrichment/enrichment-run";
import { countDeck, readDeck, type ReleaseCountResult, type ReleaseDeckResult } from "./deck";
import { rarityHaveMaxOf } from "../routes/settings";

/**
 * The slow read queries: full scans of the releases table (LIKE '%word%', json_each, counts).
 * better-sqlite3 is synchronous, so each runs on a worker thread's own read-only connection
 * (see read-runner.ts) instead of blocking the event loop that serves requests and the queue.
 * Arguments and results cross the thread boundary, so they must be plain structured-cloneable data.
 */

function releaseDeck(db: Db, input: { query: Record<string, unknown>; uid: string }): ReleaseDeckResult {
  return readDeck(db, input.query, input.uid, rarityHaveMaxOf(db, input.uid));
}

function countReleases(db: Db, input: { query: Record<string, unknown>; uid: string }): ReleaseCountResult {
  return countDeck(db, input.query, input.uid);
}

function previewEnrichment(
  db: Db,
  input: { uid: string; query: string; fresh: boolean },
): RunPreview | RunScopeError {
  return previewRun(db, input.uid, input.query, input.fresh);
}

export const READ_OPS = { releaseDeck, countReleases, previewEnrichment };

export type ReadOps = typeof READ_OPS;
export type ReadOpName = keyof ReadOps;
export type ReadOpInput<K extends ReadOpName> = Parameters<ReadOps[K]>[1];
export type ReadOpResult<K extends ReadOpName> = ReturnType<ReadOps[K]>;
