ALTER TABLE `releases` ADD `obtainability` integer DEFAULT 2 NOT NULL;--> statement-breakpoint
-- Backfill: the same statement as `refreshObtainability`. The column's default covers releases without a master.
WITH versions AS (
  SELECT id, master_id, year,
    eligible AND (instr(formats, '"name":"CD"') > 0 OR instr(formats, '"name":"File"') > 0) AS digital,
    eligible AND NOT instr(formats, '"name":"CDr"') > 0 AND (instr(formats, '"Reissue"') > 0 OR instr(formats, '"Repress"') > 0 OR instr(formats, '"Remastered"') > 0) AS tagged,
    CASE WHEN eligible AND NOT instr(formats, '"name":"CDr"') > 0 AND instr(formats, '"name":"Vinyl"') > 0 THEN year END AS vinyl_year
  FROM (
    SELECT id, master_id, year, formats,
      missing_at IS NULL AND NOT instr(formats, '"Unofficial Release"') > 0 AS eligible
    FROM releases WHERE master_id IS NOT NULL
  )
),
masters AS (
  SELECT master_id, sum(digital) AS digital, sum(tagged) AS tagged, max(vinyl_year) AS latest_vinyl_year
  FROM versions GROUP BY master_id
),
levels AS (
  SELECT v.id,
    CASE
      WHEN m.digital > v.digital THEN 0
      WHEN m.tagged > v.tagged OR v.year < m.latest_vinyl_year THEN 1
      ELSE 2
    END AS level
  FROM versions v JOIN masters m ON m.master_id = v.master_id
)
UPDATE releases SET obtainability = levels.level FROM levels
WHERE releases.id = levels.id AND releases.obtainability <> levels.level;
