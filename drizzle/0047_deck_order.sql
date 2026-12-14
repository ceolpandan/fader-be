ALTER TABLE `releases` ADD `shuffle_key` integer GENERATED ALWAYS AS ((id * 2654435761) % 4294967296) VIRTUAL;--> statement-breakpoint
CREATE INDEX `releases_shuffle_key_idx` ON `releases` (`shuffle_key`,`id`);--> statement-breakpoint
CREATE INDEX `releases_deck_rating_idx` ON `releases` (`rating_average`,`id`) WHERE "releases"."rating_average" IS NOT NULL;--> statement-breakpoint
-- Hand-edited: drizzle-kit splits the expression at the comma inside MAX().
CREATE INDEX `releases_deck_rarity_idx` ON `releases` (("want_count" * 1.0 / MAX("have_count", 1)),`want_count`,`id`) WHERE "releases"."have_count" IS NOT NULL AND "releases"."want_count" IS NOT NULL;
