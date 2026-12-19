CREATE TABLE `project_directories` (
	`project_id` text PRIMARY KEY NOT NULL,
	`path` text NOT NULL,
	`marker` text NOT NULL,
	`synced_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_directories_path_unique` ON `project_directories` (`path`);