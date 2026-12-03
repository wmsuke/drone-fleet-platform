CREATE TABLE "simulation_evidence_events" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"device_id" varchar(64) NOT NULL,
	"world_instance_id" uuid NOT NULL,
	"clock_epoch" bigint NOT NULL,
	"from_sequence" bigint NOT NULL,
	"payload_hash" varchar(64) NOT NULL,
	"message" jsonb NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "simulation_evidence_window_idx" ON "simulation_evidence_events" USING btree ("device_id","world_instance_id","clock_epoch","from_sequence");