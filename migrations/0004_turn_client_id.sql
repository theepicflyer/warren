ALTER TABLE `warren_turns` ADD `client_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `warren_turns_client` ON `warren_turns` (`client_id`);