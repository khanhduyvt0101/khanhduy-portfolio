CREATE TABLE `attribution` (
	`subject` text PRIMARY KEY NOT NULL,
	`first` text,
	`last` text,
	`origin` text NOT NULL,
	`net` text,
	`expires_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `attribution_net` ON `attribution` (`net`);