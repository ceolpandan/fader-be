import { parentPort } from "node:worker_threads";

/**
 * A stand-in read worker for read-runner tests: `slow` holds the thread for 20 s, as a long scan
 * would (nothing can interrupt it), and anything else answers at once.
 */
parentPort!.on("message", (request: { id: number; op: string }) => {
  if (request.op === "slow") {
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
      // Busy, like a query SQLite cannot interrupt.
    }
  }
  parentPort!.postMessage({ id: request.id, result: request.op });
});
