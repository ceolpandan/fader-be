import path from "node:path";
import { Worker } from "node:worker_threads";
import type { Db } from "../db/client";
import { logger } from "../util/logger";
import { READ_OPS, type ReadOpInput, type ReadOpName, type ReadOpResult } from "./read-ops";
import type { WorkerRequest, WorkerResponse } from "./read-worker";

export interface RunOptions {
  /**
   * Abort the call (e.g. the client hung up). One still waiting for a worker is dropped; one already
   * running has its worker stopped and replaced, since SQLite cannot interrupt a query, so a
   * stale scan no longer holds the worker that the next request needs.
   */
  signal?: AbortSignal;
}

/** Where the slow read queries run: on a worker thread in the server, inline in tests. */
export interface ReadRunner {
  run<K extends ReadOpName>(op: K, input: ReadOpInput<K>, options?: RunOptions): Promise<Awaited<ReadOpResult<K>>>;
  close(): Promise<void>;
}

/** Runs the op on the caller's connection, on the calling thread. For tests and tools. */
export function createInlineReadRunner(db: Db): ReadRunner {
  return {
    async run(op, input) {
      const fn = READ_OPS[op] as (db: Db, input: unknown) => never;
      return fn(db, input);
    },
    async close() {},
  };
}

interface Task {
  request: WorkerRequest;
  resolve: (result: never) => void;
  reject: (cause: unknown) => void;
  signal: AbortSignal | undefined;
}

interface Slot {
  worker: Worker;
  current: Task | null;
  /** Stopped and replaced; whatever it still reports is ignored. */
  retired: boolean;
}

/**
 * A fixed pool of worker threads, each with its own read-only connection to the database file
 * (WAL lets them read while the main thread writes). A call waits in a FIFO queue until a worker
 * is free, so a burst of heavy searches can never use more than `size` threads or starve the
 * event loop.
 */
export function createWorkerReadRunner(
  dbPath: string,
  size = 2,
  /** For tests: another worker script speaking the same messages. */
  workerFile?: string,
): ReadRunner {
  // Under ts-node-dev the worker is a .ts file and needs the TypeScript loader; compiled, it is .js.
  const file = workerFile ?? path.join(__dirname, `read-worker${path.extname(__filename)}`);
  const execArgv = file.endsWith(".ts") ? ["-r", "ts-node/register/transpile-only"] : [];

  const waiting: Task[] = [];
  const slots: Slot[] = [];
  let nextId = 1;
  let closed = false;

  function spawn(): Slot {
    const slot: Slot = { worker: new Worker(file, { workerData: { dbPath }, execArgv }), current: null, retired: false };
    slot.worker.on("message", (response: WorkerResponse) => {
      if (slot.retired) return;
      const task = slot.current;
      slot.current = null;
      if (task?.request.id === response.id) {
        if ("error" in response) task.reject(new Error(response.error));
        else task.resolve(response.result as never);
      }
      dispatch();
    });
    slot.worker.on("error", (err) => {
      if (slot.retired) return;
      logger.error("Read worker crashed", err);
      slot.current?.reject(err);
      slot.current = null;
      if (closed) return;
      slots[slots.indexOf(slot)] = spawn();
      dispatch();
    });
    return slot;
  }

  /** Stops the worker running `task` and puts a fresh one in its place. */
  function stopRunning(task: Task): boolean {
    const index = slots.findIndex((slot) => slot.current === task);
    if (index === -1) return false;
    const slot = slots[index]!;
    slot.retired = true;
    slot.current = null;
    void slot.worker.terminate();
    if (!closed) slots[index] = spawn();
    return true;
  }

  function dispatch(): void {
    for (const slot of slots) {
      if (slot.current) continue;
      let task = waiting.shift();
      while (task?.signal?.aborted) task = waiting.shift();
      if (!task) return;
      slot.current = task;
      slot.worker.postMessage(task.request);
    }
  }

  for (let i = 0; i < size; i++) slots.push(spawn());

  return {
    run(op, input, options = {}) {
      if (closed) return Promise.reject(new Error("Read runner is closed"));
      return new Promise((resolve, reject) => {
        const { signal } = options;
        const task: Task = { request: { id: nextId++, op, input }, resolve: resolve as never, reject, signal };
        signal?.addEventListener(
          "abort",
          () => {
            const queued = waiting.indexOf(task);
            if (queued !== -1) {
              waiting.splice(queued, 1);
              reject(new Error("Aborted before a read worker was free"));
              return;
            }
            if (stopRunning(task)) {
              reject(new Error("Aborted while running; its read worker was replaced"));
              dispatch();
            }
          },
          { once: true },
        );
        waiting.push(task);
        dispatch();
      });
    },
    async close() {
      closed = true;
      for (const task of waiting.splice(0)) task.reject(new Error("Read runner is closed"));
      await Promise.all(slots.map((slot) => slot.worker.terminate()));
    },
  };
}
