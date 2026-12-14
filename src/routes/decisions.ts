import { and, eq } from "drizzle-orm";
import { Router, type Response } from "express";
import type { Db } from "../db/client";
import { endPass } from "../db/decisions";
import { blindBuys, passes, releases } from "../db/schema";
import { highlightId, logger } from "../util/logger";

export interface DecisionRouterDeps {
  db: Db;
}

/** The release id of a `/:releaseId` path; null after answering 400. */
export function parseReleaseIdParam(value: string | undefined, res: Response): number | null {
  const releaseId = Number(value);
  if (!Number.isInteger(releaseId) || releaseId < 1) {
    res.status(400).json({ error: "releaseId must be a positive integer" });
    return null;
  }
  return releaseId;
}

/** True when the release is stored; otherwise answers 404. Decisions are made on release cards, so on stored releases. */
export function requireStoredRelease(db: Db, releaseId: number, res: Response): boolean {
  const stored = db.select({ id: releases.id }).from(releases).where(eq(releases.id, releaseId)).get();
  if (!stored) res.status(404).json({ error: "Release not found" });
  return stored !== undefined;
}

/**
 * `PUT` and `DELETE /:releaseId` for one exact-release decision stored per collector
 * (fader-ui docs/adr/0006-decisions-and-history.md). Both are idempotent and answer 204.
 */
function createDecisionRouter(
  deps: DecisionRouterDeps,
  table: typeof passes | typeof blindBuys,
  name: string,
  /** Run after the decision is stored, in the same transaction. */
  afterSet?: (uid: string, releaseId: number) => void,
): Router {
  const { db } = deps;
  const router = Router();

  router.put("/:releaseId", (req, res) => {
    const releaseId = parseReleaseIdParam(req.params.releaseId, res);
    if (releaseId === null || !requireStoredRelease(db, releaseId, res)) return;
    const uid = req.user!.uid;
    const now = new Date();
    db.transaction(() => {
      // Deciding again moves the time: it is the latest decision on the release.
      db.insert(table)
        .values({ uid, releaseId, createdAt: now })
        .onConflictDoUpdate({ target: [table.uid, table.releaseId], set: { createdAt: now } })
        .run();
      afterSet?.(uid, releaseId);
    });
    logger.info(`${name} release ${highlightId(releaseId)}`);
    res.status(204).end();
  });

  router.delete("/:releaseId", (req, res) => {
    const releaseId = parseReleaseIdParam(req.params.releaseId, res);
    if (releaseId === null) return;
    const uid = req.user!.uid;
    db.delete(table).where(and(eq(table.uid, uid), eq(table.releaseId, releaseId))).run();
    res.status(204).end();
  });

  return router;
}

/** `/passes`: Pass and Unpass. */
export function createPassesRouter(deps: DecisionRouterDeps): Router {
  return createDecisionRouter(deps, passes, "Passed");
}

/** `/blind-buys`: mark a release Blind buy, or take the mark off. A blind buy ends the pass on it. */
export function createBlindBuysRouter(deps: DecisionRouterDeps): Router {
  return createDecisionRouter(deps, blindBuys, "Marked blind buy:", (uid, releaseId) => endPass(deps.db, uid, releaseId));
}
