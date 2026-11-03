CREATE TABLE `insight_suppressions` (
	`key` text PRIMARY KEY NOT NULL,
	`mode` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
