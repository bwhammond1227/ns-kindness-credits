CREATE TABLE `category_suggestions` (
	`id` text PRIMARY KEY NOT NULL,
	`fid` integer NOT NULL,
	`username` text,
	`display_name` text,
	`text` text NOT NULL,
	`created_at` integer NOT NULL
);
