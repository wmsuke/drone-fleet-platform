CREATE INDEX "bridge_conflicts_event_idx" ON "bridge_conflicts" USING btree ("event_id");
--> statement-breakpoint
CREATE FUNCTION task_configuration_conflict_event_ids(command uuid)
RETURNS uuid[] LANGUAGE sql STABLE AS $$
  SELECT ARRAY(
    SELECT DISTINCT conflict.event_id
    FROM ros_command_targets target
    LEFT JOIN bridge_command_configurations binding USING (command_id)
    JOIN bridge_conflicts conflict
      ON conflict.event_id IN (target.report_event_id, binding.report_event_id)
    WHERE target.command_id = command
    ORDER BY conflict.event_id
  )
$$;
--> statement-breakpoint
CREATE FUNCTION latch_task_configuration_report_conflict(report uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  owner_device text;
BEGIN
  SELECT d.device_id INTO owner_device
  FROM bridge_reports r JOIN devices d USING (device_id)
  WHERE r.event_id = report
  FOR UPDATE OF d;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE ros_command_targets target
  SET conflicted = true, stop_confirmed = false, not_started = false
  FROM tasks t
  JOIN task_reservations reservation
    ON reservation.task_id = t.task_id AND reservation.device_id = t.device_id
  JOIN LATERAL (
    SELECT a.* FROM task_attempts a WHERE a.task_id = t.task_id
    ORDER BY a.attempt_number DESC LIMIT 1
  ) attempt ON attempt.reservation_id = reservation.reservation_id
    AND attempt.reservation_fence = reservation.fence
  LEFT JOIN bridge_command_configurations binding ON binding.command_id = attempt.command_id
  WHERE t.device_id = owner_device
    AND t.status IN ('QUEUED', 'RUNNING', 'EVALUATING', 'RECOVERING', 'WAITING_FOR_HUMAN')
    AND target.command_id = attempt.command_id
    AND report IN (target.report_event_id, binding.report_event_id)
    AND NOT target.conflicted;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION latch_task_configuration_conflict_on_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM latch_task_configuration_report_conflict(NEW.event_id);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_configuration_conflicts_latch
AFTER INSERT ON bridge_conflicts
FOR EACH ROW EXECUTE FUNCTION latch_task_configuration_conflict_on_insert();
--> statement-breakpoint
DO $$
DECLARE
  report uuid;
BEGIN
  FOR report IN
    SELECT DISTINCT r.event_id FROM bridge_reports r
    JOIN bridge_conflicts c USING (event_id)
  LOOP
    PERFORM latch_task_configuration_report_conflict(report);
  END LOOP;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION reject_task_evaluation_with_configuration_conflict()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  attempt_command uuid;
BEGIN
  SELECT a.command_id INTO attempt_command
  FROM task_attempts a
  JOIN tasks t USING (task_id)
  JOIN devices d USING (device_id)
  WHERE a.attempt_id = NEW.attempt_id
  FOR UPDATE OF d;

  IF cardinality(task_configuration_conflict_event_ids(attempt_command)) > 0 THEN
    RAISE EXCEPTION 'task configuration report is conflicted' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_evaluations_check_configuration
BEFORE INSERT ON task_evaluations
FOR EACH ROW EXECUTE FUNCTION reject_task_evaluation_with_configuration_conflict();
