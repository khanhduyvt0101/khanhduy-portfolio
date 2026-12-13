CREATE TABLE `mcp_install` (
	`install_id` text PRIMARY KEY NOT NULL,
	`secret_hash` text NOT NULL,
	`plan` text,
	`status` text DEFAULT 'free' NOT NULL,
	`checkout_id` text,
	`order_id` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `mcp_install_order_id` ON `mcp_install` (`order_id`);