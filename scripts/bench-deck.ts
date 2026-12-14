import "dotenv/config";
import { performance } from "node:perf_hooks";
import { sql } from "drizzle-orm";
import { createReadOnlyDb } from "../src/db/client";
import { countDeck, readDeck } from "../src/read/deck";
import { rarityHaveMaxOf } from "../src/routes/settings";

// Times Explore's deck on a real catalogue (fader-ui#166): the first batch, the batch after it and
// the count, for selections from broad to narrow. The target is a first batch under 300 ms.
// Runs the read ops in-process, as the read worker would, on a read-only connection; each
// selection runs twice, so the second run shows a warm page cache. Migrate the file first.
// Usage: npm run bench:deck -- [db path] [uid]   (default: DB_PATH, the collector with most fades)

const dbPath = process.argv[2] ?? process.env.DB_PATH ?? "./data/fader.sqlite";
const db = createReadOnlyDb(dbPath);
const uid =
  process.argv[3] ??
  db.all<{ uid: string }>(sql`SELECT uid FROM fades GROUP BY uid ORDER BY count(*) DESC LIMIT 1`)[0]?.uid ??
  "bench";
const rarityHaveMax = rarityHaveMaxOf(db, uid);

const SELECTIONS: [label: string, query: string][] = [
  ["everything, shuffle", ""],
  ["everything, most versions", "sort=-versions"],
  ["everything, rarest", "sort=-rarity"],
  ["everything, rating", "sort=-rating"],
  ["everything, year newest", "sort=-year"],
  ["everything, year oldest", "sort=year"],
  ["everything, obtainable first", "obtainableFirst=true"],
  ["genre Electronic", "genre=Electronic"],
  ["style Deep House", "style=Deep House"],
  ["style Dub Techno", "style=Dub Techno"],
  ["Dub Techno, rating", "style=Dub Techno&sort=-rating"],
  ["Dub Techno, obtainable first", "style=Dub Techno&obtainableFirst=true"],
  ["Dub Techno vinyl 1990s not Germany", "style=Dub Techno&format=Vinyl&excludeCountry=Germany&yearMin=1990&yearMax=1999"],
  ["Gabber from Japan", "style=Gabber&country=Japan"],
  ["seller (largest)", `seller=${sellerWith("DESC")}`],
  ["seller (smallest)", `seller=${sellerWith("ASC")}`],
  ["scrape", `scrape=${db.all<{ id: number }>(sql`SELECT id FROM scrapes ORDER BY id LIMIT 1`)[0]?.id ?? 0}`],
  ["search 'persuader'", "q=persuader"],
];

function sellerWith(direction: "ASC" | "DESC"): string {
  const row = db.all<{ seller: string }>(
    sql.raw(`SELECT seller_username AS seller FROM seller_inventory WHERE status = 'active' GROUP BY 1 ORDER BY count(*) ${direction} LIMIT 1`),
  )[0];
  return row?.seller ?? "none";
}

function time<T>(run: () => T): [T, number] {
  const started = performance.now();
  const result = run();
  return [result, performance.now() - started];
}

const fmt = (ms: number) => `${ms.toFixed(0).padStart(7)} ms`;

console.log(`Deck benchmark on ${dbPath}, collector ${uid}, rarity limit ${rarityHaveMax}\n`);
console.log(`${"selection".padEnd(38)} ${"run".padEnd(4)} ${"first batch".padStart(11)} ${"next batch".padStart(11)} ${"count".padStart(11)}  total`);
const slow: string[] = [];
for (const [label, queryString] of SELECTIONS) {
  const query: Record<string, unknown> = Object.fromEntries(new URLSearchParams(queryString));
  // A fixed start, so both runs read the same releases.
  if (!queryString.includes("sort=")) query.start = "2147483648";
  for (const run of [1, 2]) {
    const [first, firstMs] = time(() => readDeck(db, query, uid, rarityHaveMax));
    if ("error" in first) throw new Error(`${label}: ${first.error}`);
    const cursor = first.deck.nextCursor;
    const [, nextMs] = cursor ? time(() => readDeck(db, { ...query, cursor }, uid, rarityHaveMax)) : [null, 0];
    const [counted, countMs] = time(() => countDeck(db, query, uid, rarityHaveMax));
    if ("error" in counted) throw new Error(`${label}: ${counted.error}`);
    console.log(
      `${(run === 1 ? label : "").padEnd(38)} ${String(run).padEnd(4)} ${fmt(firstMs)} ${cursor ? fmt(nextMs) : "     (end)"} ${fmt(countMs)}  ${counted.count.total.toLocaleString("en")}`,
    );
    if (run === 2 && firstMs > 300) slow.push(`${label} (${firstMs.toFixed(0)} ms)`);
  }
}
console.log(slow.length === 0 ? "\nEvery first batch is under 300 ms when warm." : `\nOver 300 ms warm: ${slow.join(", ")}`);
