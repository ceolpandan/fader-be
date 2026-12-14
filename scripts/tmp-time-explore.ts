import "dotenv/config";
import { performance } from "node:perf_hooks";
import { sql } from "drizzle-orm";
import { createReadOnlyDb } from "../src/db/client";
import { READ_OPS } from "../src/read/read-ops";
const db = createReadOnlyDb(process.env.DB_PATH!);
const uid = db.all<{ uid: string }>(sql`SELECT uid FROM discogs_tokens LIMIT 1`)[0]!.uid;
for (const [op, query] of [["listReleases", { page: "1", pageSize: "50" }], ["countReleases", {}]] as const) {
  const t = performance.now();
  const r = (READ_OPS as any)[op](db, { query, uid });
  console.log(op, Math.round(performance.now() - t), "ms", JSON.stringify(r).slice(0, 120));
}
