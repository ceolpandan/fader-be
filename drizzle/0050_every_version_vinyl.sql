ALTER TABLE `releases` ADD `every_version_vinyl` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Backfill: the same statement as `refreshEveryVersionVinyl`.
WITH versions AS (
  SELECT id, master_id,
    (instr(formats, '"name":"Vinyl"') > 0 AND NOT EXISTS (SELECT 1 FROM json_each(formats) WHERE json_extract(value, '$.name') NOT IN ('Vinyl', 'Box Set', 'All Media'))) AS vinyl,
    (missing_at IS NULL AND NOT instr(formats, '"Unofficial Release"') > 0) AND EXISTS (SELECT 1 FROM json_each(formats) WHERE json_extract(value, '$.name') NOT IN ('Vinyl', 'Box Set', 'All Media')) AS against
  FROM releases
),
masters AS (
  SELECT master_id, max(against) AS against FROM versions WHERE master_id IS NOT NULL GROUP BY master_id
),
flags AS (
  SELECT v.id, v.vinyl AND NOT coalesce(m.against, 0) AS flag
  FROM versions v LEFT JOIN masters m ON m.master_id = v.master_id
)
UPDATE releases SET every_version_vinyl = flags.flag FROM flags
WHERE releases.id = flags.id AND releases.every_version_vinyl <> flags.flag;
