CREATE TABLE `blind_buys` (
	`uid` text NOT NULL,
	`release_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`uid`, `release_id`)
);
--> statement-breakpoint
CREATE TABLE `history` (
	`uid` text NOT NULL,
	`release_id` integer NOT NULL,
	`viewed_at` integer NOT NULL,
	PRIMARY KEY(`uid`, `release_id`)
);
--> statement-breakpoint
CREATE INDEX `history_uid_viewed_idx` ON `history` (`uid`,`viewed_at`,`release_id`);--> statement-breakpoint
CREATE TABLE `passes` (
	`uid` text NOT NULL,
	`release_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`uid`, `release_id`)
);
