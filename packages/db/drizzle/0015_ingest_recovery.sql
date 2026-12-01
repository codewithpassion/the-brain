ALTER TABLE `documents` ADD `ingest_workflow_id` text;--> statement-breakpoint
ALTER TABLE `documents` ADD `ingest_payload` text;--> statement-breakpoint
ALTER TABLE `documents` ADD `ingest_attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `documents` ADD `ingest_error` text;
