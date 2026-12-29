CREATE TABLE `agent_session_items` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` text NOT NULL,
	`item_id` text NOT NULL,
	`item` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_items_id` ON `agent_session_items` (`session_id`,`item_id`);--> statement-breakpoint
CREATE INDEX `agent_session_items_order` ON `agent_session_items` (`session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `canvas_previews` (
	`canvas_id` text PRIMARY KEY NOT NULL,
	`update_id` integer NOT NULL,
	`elements` integer NOT NULL,
	`asset_ids` text NOT NULL,
	FOREIGN KEY (`canvas_id`) REFERENCES `canvases`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
DROP INDEX `media_sources_source`;--> statement-breakpoint
CREATE INDEX `media_sources_canvas` ON `media_sources` (`canvas_id`);--> statement-breakpoint
CREATE INDEX `media_sources_source` ON `media_sources` (`source_type`,`source_id`,`owner_id`);--> statement-breakpoint
ALTER TABLE `assets` ADD `video_duration` real;--> statement-breakpoint
ALTER TABLE `canvas_checkpoints` ADD `scope_canvas_id` text;--> statement-breakpoint
ALTER TABLE `canvas_checkpoints` ADD `missing_assets` text;--> statement-breakpoint
UPDATE `canvas_checkpoints` SET `scope_canvas_id` = `source_canvas_id` WHERE `source_canvas_id` IS NOT NULL;
