CREATE TABLE "task_attempts" (
	"attempt_id" uuid PRIMARY KEY NOT NULL,
	"task_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"previous_attempt_id" uuid,
	"command_id" uuid NOT NULL,
	"reservation_id" uuid NOT NULL,
	"reservation_fence" bigint NOT NULL,
	"server_instance_id" uuid NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"start_deadline" timestamp with time zone NOT NULL,
	"result_deadline" timestamp with time zone NOT NULL,
	CONSTRAINT "task_attempts_command_id_unique" UNIQUE("command_id"),
	CONSTRAINT "task_attempt_previous_valid" CHECK (("task_attempts"."attempt_number"=1 AND "task_attempts"."previous_attempt_id" IS NULL) OR ("task_attempts"."attempt_number">1 AND "task_attempts"."previous_attempt_id" IS NOT NULL AND "task_attempts"."previous_attempt_id"<>"task_attempts"."attempt_id")),
	CONSTRAINT "task_attempt_deadline_valid" CHECK ("task_attempts"."created_at" < "task_attempts"."start_deadline" AND "task_attempts"."start_deadline" < "task_attempts"."result_deadline"),
	CONSTRAINT "task_attempt_status_valid" CHECK ("task_attempts"."status" IN ('PREPARED','DISPATCHING','RUNNING','EVALUATING','SUCCEEDED','FAILED','CANCELLED','UNCERTAIN','REJECTED'))
);
--> statement-breakpoint
CREATE TABLE "task_evaluations" (
	"evaluation_id" uuid PRIMARY KEY NOT NULL,
	"attempt_id" uuid NOT NULL,
	"evaluation_key" varchar(64) NOT NULL,
	"supersedes" uuid,
	"outcome" text NOT NULL,
	"evaluator" jsonb NOT NULL,
	"evidence" jsonb NOT NULL,
	"predicates" jsonb NOT NULL,
	"evaluated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_events" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"task_id" uuid NOT NULL,
	"attempt_id" uuid,
	"revision" integer NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"detail" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_interventions" (
	"intervention_id" uuid PRIMARY KEY NOT NULL,
	"task_id" uuid NOT NULL,
	"attempt_id" uuid,
	"recovery_id" uuid,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"reason" text NOT NULL,
	"actor_id" text,
	"requested_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"outcome" text
);
--> statement-breakpoint
CREATE TABLE "task_recoveries" (
	"recovery_id" uuid PRIMARY KEY NOT NULL,
	"attempt_id" uuid NOT NULL,
	"evaluation_id" uuid,
	"cause_event_id" uuid,
	"next_attempt_id" uuid,
	"status" text NOT NULL,
	"reason" text NOT NULL,
	"budget" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	CONSTRAINT "task_recoveries_next_attempt_id_unique" UNIQUE("next_attempt_id")
);
--> statement-breakpoint
CREATE TABLE "task_reservations" (
	"device_id" varchar(64) PRIMARY KEY NOT NULL,
	"task_id" uuid,
	"reservation_id" uuid NOT NULL,
	"fence" bigint NOT NULL,
	CONSTRAINT "task_reservations_task_id_unique" UNIQUE("task_id"),
	CONSTRAINT "task_reservations_reservation_id_unique" UNIQUE("reservation_id"),
	CONSTRAINT "task_reservation_fence_valid" CHECK ("task_reservations"."fence" > 0)
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"device_id" varchar(64) NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"request_hash" varchar(64) NOT NULL,
	"definition" jsonb NOT NULL,
	"definition_hash" varchar(64) NOT NULL,
	"status" text NOT NULL,
	"outcome" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	CONSTRAINT "tasks_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "task_status_valid" CHECK ("tasks"."status" IN ('QUEUED','RUNNING','EVALUATING','SUCCEEDED','FAILED','CANCELLED','RECOVERING','WAITING_FOR_HUMAN')),
	CONSTRAINT "task_outcome_valid" CHECK (("tasks"."status" IN ('SUCCEEDED','FAILED','CANCELLED') AND "tasks"."outcome" IS NOT DISTINCT FROM "tasks"."status") OR ("tasks"."status"='WAITING_FOR_HUMAN' AND "tasks"."outcome" IS NOT DISTINCT FROM 'UNCERTAIN') OR ("tasks"."status" IN ('QUEUED','RUNNING','EVALUATING','RECOVERING') AND "tasks"."outcome" IS NULL)),
	CONSTRAINT "task_deadline_valid" CHECK ("tasks"."deadline" > "tasks"."created_at" AND "tasks"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_actor_valid";--> statement-breakpoint
ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_target_valid";--> statement-breakpoint
ALTER TABLE "task_attempts" ADD CONSTRAINT "task_attempts_task_id_tasks_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("task_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_attempts" ADD CONSTRAINT "task_attempts_command_id_ros_command_targets_command_id_fk" FOREIGN KEY ("command_id") REFERENCES "public"."ros_command_targets"("command_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_evaluations" ADD CONSTRAINT "task_evaluations_attempt_id_task_attempts_attempt_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."task_attempts"("attempt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_evaluations" ADD CONSTRAINT "task_evaluations_supersedes_task_evaluations_evaluation_id_fk" FOREIGN KEY ("supersedes") REFERENCES "public"."task_evaluations"("evaluation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_task_id_tasks_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("task_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_attempt_id_task_attempts_attempt_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."task_attempts"("attempt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_interventions" ADD CONSTRAINT "task_interventions_task_id_tasks_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("task_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_interventions" ADD CONSTRAINT "task_interventions_attempt_id_task_attempts_attempt_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."task_attempts"("attempt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_interventions" ADD CONSTRAINT "task_interventions_recovery_id_task_recoveries_recovery_id_fk" FOREIGN KEY ("recovery_id") REFERENCES "public"."task_recoveries"("recovery_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_recoveries" ADD CONSTRAINT "task_recoveries_attempt_id_task_attempts_attempt_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."task_attempts"("attempt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_recoveries" ADD CONSTRAINT "task_recoveries_evaluation_id_task_evaluations_evaluation_id_fk" FOREIGN KEY ("evaluation_id") REFERENCES "public"."task_evaluations"("evaluation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_recoveries" ADD CONSTRAINT "task_recoveries_cause_event_id_task_events_event_id_fk" FOREIGN KEY ("cause_event_id") REFERENCES "public"."task_events"("event_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_recoveries" ADD CONSTRAINT "task_recoveries_next_attempt_id_task_attempts_attempt_id_fk" FOREIGN KEY ("next_attempt_id") REFERENCES "public"."task_attempts"("attempt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_reservations" ADD CONSTRAINT "task_reservations_device_id_devices_device_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("device_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_reservations" ADD CONSTRAINT "task_reservations_task_id_tasks_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("task_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_device_id_devices_device_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("device_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attempt_number_idx" ON "task_attempts" USING btree ("task_id","attempt_number");--> statement-breakpoint
CREATE UNIQUE INDEX "task_attempt_scope_idx" ON "task_attempts" USING btree ("task_id","attempt_id");--> statement-breakpoint
ALTER TABLE "task_attempts" ADD CONSTRAINT "task_attempts_task_id_previous_attempt_id_task_attempts_task_id_attempt_id_fk" FOREIGN KEY ("task_id","previous_attempt_id") REFERENCES "public"."task_attempts"("task_id","attempt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "task_evaluation_key_idx" ON "task_evaluations" USING btree ("attempt_id","evaluation_key");--> statement-breakpoint
CREATE UNIQUE INDEX "task_event_revision_idx" ON "task_events" USING btree ("task_id","revision");--> statement-breakpoint
CREATE INDEX "tasks_pending_deadline_idx" ON "tasks" USING btree ("deadline","task_id");--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_valid" CHECK (("audit_logs"."actor_kind"='anonymous' AND "audit_logs"."actor_id" IS NULL) OR ("audit_logs"."actor_kind"='system' AND "audit_logs"."actor_id" IS NOT NULL AND "audit_logs"."actor_id" IN ('telemetry-ingestor','alert-evaluator','operation-evaluator','ota-worker','cancel-worker','task-worker')));--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_target_valid" CHECK ("audit_logs"."target_kind" IN ('group','device','command','operation','alert','release','deployment','task'));
--> statement-breakpoint
CREATE FUNCTION "protect_task_history"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'tasks' AND
     to_jsonb(NEW) - ARRAY['status','outcome','revision'] = to_jsonb(OLD) - ARRAY['status','outcome','revision'] THEN
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'task_attempts' AND to_jsonb(NEW) - 'status' = to_jsonb(OLD) - 'status' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'immutable task history' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tasks_keep_definition" BEFORE UPDATE ON "tasks" FOR EACH ROW EXECUTE FUNCTION "protect_task_history"();
--> statement-breakpoint
CREATE TRIGGER "task_attempts_keep_identity" BEFORE UPDATE ON "task_attempts" FOR EACH ROW EXECUTE FUNCTION "protect_task_history"();
--> statement-breakpoint
CREATE TRIGGER "task_events_append_only" BEFORE UPDATE ON "task_events" FOR EACH ROW EXECUTE FUNCTION "protect_task_history"();
--> statement-breakpoint
CREATE TRIGGER "task_evaluations_append_only" BEFORE UPDATE ON "task_evaluations" FOR EACH ROW EXECUTE FUNCTION "protect_task_history"();
