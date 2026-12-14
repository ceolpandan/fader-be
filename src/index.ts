import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { createApp } from "./app";
import { createDb } from "./db/client";
import { getDiscogsToken } from "./db/discogs-tokens";
import {
  getAllMasterVersionReleaseIds,
  getCollectionCount,
  getCollectionPage,
  getInventory,
  getRelease,
  getUserCurrency,
  getUserProfile,
  deleteWantlistItem,
  addWantlistItem,
  getWantlistCount,
  getWantlistPage,
  searchFirstReleaseId,
} from "./discogs-client";
import { settleScansAfterRestart } from "./digital/digital-scan";
import { failRun, finishRunsWithNothingLeft, finishRunWhenSettled } from "./enrichment/enrichment-run";
import { createDiscogsProfileHandler } from "./indexing/discogs-profile-handler";
import { createDiscogsSyncHandler } from "./indexing/discogs-sync-handler";
import { createFadeLookupHandler, markFadeLookupFailed } from "./indexing/fade-lookup-handler";
import { createInventoryPageHandler } from "./indexing/inventory-page-handler";
import { createReleaseDetailHandler } from "./indexing/release-detail-handler";
import { checkRunCompletion, failOrphanedRuns, markRunAborted } from "./indexing/run-completion";
import { createSellerProfileHandler } from "./indexing/seller-profile-handler";
import { startSoldInventoryPurgeLoop } from "./indexing/sold-inventory-purge";
import { startHistoryPruneLoop } from "./db/history";
import { createWantlistRemoveHandler } from "./indexing/wantlist-remove-handler";
import { createWantlistAddHandler } from "./indexing/wantlist-add-handler";
import { DiscogsQueue } from "./queue/discogs-queue";
import { createWorkerReadRunner } from "./read/read-runner";
import { createScrapeSearchHandler, failScrapeSearches, settleScrapeSearch } from "./scrapes/scrape-search";
import { logger } from "./util/logger";

process.on("uncaughtException", (err) => {
  logger.error("Uncaught exception", err);
});

process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled rejection", reason);
});

const port = Number(process.env.PORT) || 3000;

const dbPath = process.env.DB_PATH ?? "./data/fader.sqlite";
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = createDb(dbPath);

const queue = new DiscogsQueue(db);
queue.registerHandler(
  "fade_lookup",
  createFadeLookupHandler({
    db,
    enqueue: (job) => queue.enqueue(job),
    getToken: (uid) => getDiscogsToken(db, uid),
    getRelease,
    getMasterVersionReleaseIds: getAllMasterVersionReleaseIds,
  }),
);
queue.registerHandler(
  "release_detail",
  createReleaseDetailHandler({
    db,
    getToken: (uid) => getDiscogsToken(db, uid),
    getRelease,
    getCurrency: getUserCurrency,
  }),
);
queue.registerHandler(
  "discogs_profile",
  createDiscogsProfileHandler({
    db,
    getToken: (uid) => getDiscogsToken(db, uid),
    getCollectionCount,
    getWantlistCount,
  }),
);
queue.registerHandler(
  "discogs_sync",
  createDiscogsSyncHandler({
    db,
    enqueue: (job) => queue.enqueue(job),
    getToken: (uid) => getDiscogsToken(db, uid),
    getWantlistPage,
    getCollectionPage,
  }),
);
queue.registerHandler(
  "wantlist_remove",
  createWantlistRemoveHandler({ db, getToken: (uid) => getDiscogsToken(db, uid), deleteWantlistItem }),
);
queue.registerHandler(
  "wantlist_add",
  createWantlistAddHandler({ db, enqueue: (job) => queue.enqueue(job), getToken: (uid) => getDiscogsToken(db, uid), addWantlistItem }),
);
queue.registerHandler(
  "inventory_page",
  createInventoryPageHandler({
    db,
    enqueue: (job) => queue.enqueue(job),
    getToken: (uid) => getDiscogsToken(db, uid),
    getInventory,
    getUserProfile,
  }),
);
queue.registerHandler(
  "seller_profile",
  createSellerProfileHandler({
    db,
    enqueue: (job) => queue.enqueue(job),
    getToken: (uid) => getDiscogsToken(db, uid),
    getUserProfile,
  }),
);
queue.onSettled((job) => markFadeLookupFailed(db, job));
queue.registerHandler(
  "scrape_search",
  createScrapeSearchHandler({ db, queue, getToken: (uid) => getDiscogsToken(db, uid), searchFirstReleaseId }),
);
queue.onSettled((job) => finishRunWhenSettled(db, job));
queue.onSettled((job) => checkRunCompletion(db, job.runId));
queue.onSettled((job) => settleScrapeSearch(db, job));
queue.onRunAborted((runId, cause) => failRun(db, runId, cause));
queue.onRunAborted((runId) => failScrapeSearches(db, runId));
queue.onRunAborted((runId) => markRunAborted(db, runId));
// Runs and their jobs are stored, so a run the server stopped in the middle of carries on.
finishRunsWithNothingLeft(db);
// A digital scan the server stopped lost its curl with it, so it waits for a fresh one.
settleScansAfterRestart(db);
queue.start();
// A seller still `running` with no job left (the server stopped mid-start) could never be indexed again.
const orphaned = failOrphanedRuns(db);
if (orphaned > 0) logger.warn(`Marked ${orphaned} orphaned running seller(s) as error`);
startSoldInventoryPurgeLoop(db);
startHistoryPruneLoop(db);

const readRunner = createWorkerReadRunner(dbPath, Number(process.env.READ_WORKERS) || 2);
const app = createApp({ db, queue, readRunner });

app.listen(port, () => {
  logger.info(`fader-be listening on http://localhost:${port}`);
  logger.info(`Swagger UI: http://localhost:${port}/docs`);
});
