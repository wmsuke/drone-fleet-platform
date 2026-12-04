CREATE TABLE "task_execution_contexts" (
	"execution_context_id" uuid PRIMARY KEY NOT NULL,
	"attempt_id" uuid NOT NULL,
	"desired" jsonb NOT NULL,
	CONSTRAINT "task_execution_contexts_attempt_id_unique" UNIQUE("attempt_id")
);
--> statement-breakpoint
ALTER TABLE "bridge_command_configurations" ADD COLUMN "start_event_id" uuid;--> statement-breakpoint
ALTER TABLE "task_evaluations" ADD COLUMN "execution_context_id" uuid;--> statement-breakpoint
ALTER TABLE "task_execution_contexts" ADD CONSTRAINT "task_execution_contexts_attempt_id_task_attempts_attempt_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."task_attempts"("attempt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "task_context_attempt_scope_idx" ON "task_execution_contexts" USING btree ("attempt_id","execution_context_id");--> statement-breakpoint
ALTER TABLE "bridge_command_configurations" ADD CONSTRAINT "bridge_command_configurations_start_event_id_bridge_action_events_event_id_fk" FOREIGN KEY ("start_event_id") REFERENCES "public"."bridge_action_events"("event_id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
INSERT INTO task_execution_contexts (execution_context_id, attempt_id, desired)
SELECT gen_random_uuid(), attempt_id, '{"status":"LEGACY_UNRECORDED"}'::jsonb FROM task_attempts;
--> statement-breakpoint
WITH evidence AS (
  SELECT DISTINCT ON (b.command_id) b.command_id, e.event_id
  FROM task_attempts a
  JOIN bridge_command_configurations b USING (command_id)
  JOIN bridge_action_events e USING (command_id)
  WHERE e.disposition = 'APPLIED'
    AND e.message->>'kind' IN ('FEEDBACK', 'EXECUTION')
    AND e.message->>'goalId' = b.goal_id::text
    AND e.message->>'configurationId' = b.configuration_id
    AND (e.message->>'startedAt')::timestamptz = b.started_at
  ORDER BY b.command_id, e.received_at, e.event_id
)
UPDATE bridge_command_configurations b SET start_event_id = evidence.event_id
FROM evidence WHERE b.command_id = evidence.command_id;
--> statement-breakpoint
ALTER TABLE task_evaluations DISABLE TRIGGER task_evaluations_append_only;
--> statement-breakpoint
UPDATE task_evaluations AS e
SET execution_context_id = c.execution_context_id
FROM task_execution_contexts AS c
WHERE c.attempt_id = e.attempt_id;
--> statement-breakpoint
ALTER TABLE task_evaluations ENABLE TRIGGER task_evaluations_append_only;
--> statement-breakpoint
ALTER TABLE task_evaluations ALTER COLUMN execution_context_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "task_evaluations" ADD CONSTRAINT "task_evaluation_context_scope_fk" FOREIGN KEY ("attempt_id","execution_context_id") REFERENCES "public"."task_execution_contexts"("attempt_id","execution_context_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "task_evaluation_attempt_scope_idx" ON "task_evaluations" USING btree ("attempt_id","evaluation_id");--> statement-breakpoint
ALTER TABLE "task_evaluations" ADD CONSTRAINT "task_evaluation_supersedes_scope_fk" FOREIGN KEY ("attempt_id","supersedes") REFERENCES "public"."task_evaluations"("attempt_id","evaluation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE TRIGGER task_execution_contexts_append_only
BEFORE UPDATE ON task_execution_contexts FOR EACH ROW EXECUTE FUNCTION protect_task_history();
--> statement-breakpoint
CREATE FUNCTION require_task_execution_context() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM task_execution_contexts WHERE attempt_id = NEW.attempt_id) THEN
    RAISE EXCEPTION 'task attempt requires an execution context' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER task_attempt_requires_execution_context
AFTER INSERT ON task_attempts DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION require_task_execution_context();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION bridge_immutable_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) - 'stop_confirmed' IS DISTINCT FROM to_jsonb(OLD) - 'stop_confirmed' THEN
    RAISE EXCEPTION 'Bridge execution configuration reference is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION task_configuration_current(device text, expected text, checked_at timestamptz)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1
    FROM bridge_configuration_heads h
    JOIN bridge_reports r ON r.event_id = h.report_event_id
    JOIN bridge_configurations c ON c.configuration_id = h.configuration_id
    WHERE h.device_id = device AND h.configuration_id = expected
      AND (h.desired_id IS NULL OR h.desired_id = expected)
      AND c.snapshot->'ai'->>'status' = 'NOT_APPLICABLE'
      AND r.received_at <= checked_at AND r.received_at > checked_at - interval '15 seconds'
      AND (r.message->>'timestamp')::timestamptz <= checked_at
      AND (r.message->>'timestamp')::timestamptz > checked_at - interval '15 seconds'
      AND NOT EXISTS (SELECT 1 FROM bridge_conflicts x WHERE x.event_id = r.event_id)
      AND NOT EXISTS (
        SELECT 1 FROM bridge_reports x
        WHERE x.device_id = device AND x.received_at >= r.received_at
          AND x.disposition IN ('CONFLICT', 'ACTIVE_EXECUTION', 'JOURNAL_MISMATCH', 'CLOCK_INVALID')
          AND (x.message->>'timestamp')::timestamptz >= (r.message->>'timestamp')::timestamptz
          AND (x.message->>'journalId' <> r.message->>'journalId' OR
               (x.message->>'reportSequence')::bigint >= h.report_sequence)
      )
  )
$$;
