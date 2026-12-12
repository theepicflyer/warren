CREATE TABLE `warren_audit` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`user_id` integer,
	`via` text NOT NULL,
	`detail` text,
	`table_name` text NOT NULL,
	`row_id` integer NOT NULL,
	`action` text NOT NULL,
	`before` text,
	`after` text
);
--> statement-breakpoint
CREATE INDEX `warren_audit_row` ON `warren_audit` (`table_name`,`row_id`);--> statement-breakpoint
CREATE INDEX `warren_audit_user` ON `warren_audit` (`user_id`);