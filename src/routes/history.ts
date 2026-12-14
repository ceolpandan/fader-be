import { Router } from "express";
import type { Db } from "../db/client";
import { listHistory, recordView } from "../db/history";
import { parseReleaseIdParam, requireStoredRelease } from "./decisions";

export interface HistoryRouterDeps {
  db: Db;
}

/** `/history` (fader-ui docs/adr/0006-decisions-and-history.md): the release cards shown, with the decision on each. */
export function createHistoryRouter(deps: HistoryRouterDeps): Router {
  const { db } = deps;
  const router = Router();

  router.get("/", (req, res) => {
    const result = listHistory(db, req.user!.uid, { ...req.query });
    if ("error" in result) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.set("Cache-Control", "no-store").json(result.page);
  });

  /** Records that a release card was shown; the UI calls it as each card appears. */
  router.put("/:releaseId", (req, res) => {
    const releaseId = parseReleaseIdParam(req.params.releaseId, res);
    if (releaseId === null || !requireStoredRelease(db, releaseId, res)) return;
    recordView(db, req.user!.uid, releaseId);
    res.status(204).end();
  });

  return router;
}
