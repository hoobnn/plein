CREATE TABLE `preset_edits` (
	`owner_id` text NOT NULL,
	`id` text NOT NULL,
	`updated_at` integer NOT NULL,
	`revision` text NOT NULL,
	`content` text NOT NULL,
	PRIMARY KEY(`owner_id`, `id`)
);
