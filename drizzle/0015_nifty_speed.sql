CREATE TABLE `vendor_map` (
	`key` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`direction` text NOT NULL,
	`category_id` integer,
	`status` text NOT NULL,
	`source` text,
	`answers_json` text,
	`sample` text,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `vendor_map_status_idx` ON `vendor_map` (`status`);