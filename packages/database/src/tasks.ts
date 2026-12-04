import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  createCommandsTopic,
  returnHomeTaskDefinition,
  taskModelContextSchema,
  type TaskRequest,
} from "@drone-fleet/protocol";
import { appendAudit } from "./audit.js";
import { bridgeDigest } from "./bridge.js";
import type { Database } from "./connection.js";
import {
  reserveRosCommand,
  rosReadiness,
  RosCommandError,
  type Transaction,
} from "./ros-commands.js";
import {
  commandOutbox,
  bridgeActionEvents,
  bridgeCommandConfigurations,
  bridgeConfigurations,
  bridgeReports,
  commands,
  devices,
  rosCommandTargets,
  taskAttempts,
  taskEvents,
  taskEvaluations,
  taskExecutionContexts,
  taskReservations,
  tasks,
} from "./schema.js";
import { alias } from "drizzle-orm/pg-core";

export class TaskAdmissionError extends Error {
  constructor(
    readonly status: 404 | 409,
    reason: string,
  ) {
    super(reason);
  }
}

// All admission paths hold the same device row locks before checking ownership.
export async function assertNotTaskReserved(
  tx: Pick<Database, "select">,
  ids: string[],
) {
  const [reservation] = await tx
    .select({ id: taskReservations.taskId })
    .from(taskReservations)
    .where(
      and(
        inArray(taskReservations.deviceId, ids),
        isNotNull(taskReservations.taskId),
      ),
    )
    .limit(1);
  if (reservation) throw new RosCommandError("DEVICE_RESERVED_FOR_TASK");
}

const appliedReports = alias(bridgeReports, "task_applied_reports");

function history(tx: Pick<Database, "select">, taskId: string) {
  return tx
    .select({
      task: {
        taskId: tasks.taskId,
        deviceId: tasks.deviceId,
        definition: tasks.definition,
        definitionHash: tasks.definitionHash,
        status: tasks.status,
        outcome: tasks.outcome,
        createdAt: tasks.createdAt,
        deadline: tasks.deadline,
        revision: tasks.revision,
      },
      attempt: {
        attemptId: taskAttempts.attemptId,
        attemptNumber: taskAttempts.attemptNumber,
        previousAttemptId: taskAttempts.previousAttemptId,
        commandId: taskAttempts.commandId,
        goalId: rosCommandTargets.goalId,
        serverInstanceId: taskAttempts.serverInstanceId,
        status: taskAttempts.status,
        createdAt: taskAttempts.createdAt,
        startDeadline: taskAttempts.startDeadline,
        resultDeadline: taskAttempts.resultDeadline,
        deliveryStatus: commands.status,
        executionStatus: commands.executionStatus,
        configurationReportConflictEventIds: sql<
          string[]
        >`task_configuration_conflict_event_ids(${taskAttempts.commandId})`,
      },
      context: taskExecutionContexts,
      configuration: bridgeConfigurations.snapshot,
      expected: {
        configurationId: rosCommandTargets.configurationId,
        reportEventId: bridgeReports.eventId,
        reportHash: bridgeReports.payloadHash,
        reportedAt: bridgeReports.receivedAt,
      },
      applied: {
        configurationId: bridgeCommandConfigurations.configurationId,
        goalId: bridgeCommandConfigurations.goalId,
        startedAt: bridgeCommandConfigurations.startedAt,
        reportEventId: appliedReports.eventId,
        reportHash: appliedReports.payloadHash,
        reportedAt: appliedReports.receivedAt,
        startEventId: bridgeCommandConfigurations.startEventId,
        startEventHash: bridgeActionEvents.payloadHash,
      },
    })
    .from(tasks)
    .innerJoin(taskAttempts, eq(taskAttempts.taskId, tasks.taskId))
    .innerJoin(
      rosCommandTargets,
      eq(rosCommandTargets.commandId, taskAttempts.commandId),
    )
    .innerJoin(commands, eq(commands.commandId, taskAttempts.commandId))
    .innerJoin(
      taskExecutionContexts,
      eq(taskExecutionContexts.attemptId, taskAttempts.attemptId),
    )
    .innerJoin(
      bridgeConfigurations,
      eq(
        bridgeConfigurations.configurationId,
        rosCommandTargets.configurationId,
      ),
    )
    .innerJoin(
      bridgeReports,
      eq(bridgeReports.eventId, rosCommandTargets.reportEventId),
    )
    .leftJoin(
      bridgeCommandConfigurations,
      eq(bridgeCommandConfigurations.commandId, taskAttempts.commandId),
    )
    .leftJoin(
      appliedReports,
      eq(appliedReports.eventId, bridgeCommandConfigurations.reportEventId),
    )
    .leftJoin(
      bridgeActionEvents,
      eq(bridgeActionEvents.eventId, bridgeCommandConfigurations.startEventId),
    )
    .where(eq(tasks.taskId, taskId))
    .orderBy(asc(taskAttempts.attemptNumber));
}

async function find(tx: Pick<Database, "select">, taskId: string) {
  const rows = await history(tx, taskId);
  const first = rows[0];
  if (!first) return null;
  const evaluations = await tx
    .select()
    .from(taskEvaluations)
    .where(
      inArray(
        taskEvaluations.attemptId,
        rows.map(({ attempt }) => attempt.attemptId),
      ),
    )
    .orderBy(
      asc(taskEvaluations.evaluatedAt),
      asc(taskEvaluations.evaluationId),
    );
  return {
    ...first.task,
    attempts: rows.map(
      ({ attempt, context, configuration, expected, applied }) => ({
        ...attempt,
        executionContextId: context.executionContextId,
        executionContext: {
          desired: context.desired,
          expected,
          applied: applied.startedAt ? applied : null,
          configuration,
          home: {
            homeId: configuration.homeId,
            frameId: configuration.namespace.slice(1) + "/map",
            worldInstanceId: configuration.serverInstanceId,
          },
          evaluatorRef: first.task.definition.evaluatorRef,
          recoveryPolicyRef: first.task.definition.recoveryPolicyRef,
          ...taskModelContextSchema.parse({
            model: configuration.ai,
            modelRefs: [],
          }),
        },
        evaluations: evaluations.filter(
          (evaluation) => evaluation.attemptId === attempt.attemptId,
        ),
      }),
    ),
  };
}

function appendTaskEvent(
  tx: Transaction,
  taskId: string,
  attemptId: string,
  revision: number,
  kind: string,
  occurredAt: Date,
  detail: Record<string, unknown>,
) {
  return tx.insert(taskEvents).values({
    eventId: randomUUID(),
    taskId,
    attemptId,
    revision,
    kind,
    occurredAt,
    detail,
  });
}

export function createTaskRepository(db: Database, now = () => new Date()) {
  return {
    async create(request: TaskRequest, idempotencyKey: string) {
      const requestHash = bridgeDigest(request);
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`task-key:${idempotencyKey}`},0))`,
        );
        const [previous] = await tx
          .select({ id: tasks.taskId, hash: tasks.requestHash })
          .from(tasks)
          .where(eq(tasks.idempotencyKey, idempotencyKey));
        if (previous) {
          if (previous.hash !== requestHash)
            throw new TaskAdmissionError(409, "IDEMPOTENCY_CONFLICT");
          return (await find(tx, previous.id))!;
        }
        const { deviceId, type } = request;
        const [device] = await tx
          .select({ deviceId: devices.deviceId })
          .from(devices)
          .where(eq(devices.deviceId, deviceId))
          .for("update");
        if (!device) throw new TaskAdmissionError(404, "DEVICE_NOT_FOUND");
        await assertNotTaskReserved(tx, [deviceId]);
        const createdAt = now();
        const readiness = await rosReadiness(tx, deviceId, type, createdAt);
        if (
          readiness?.configuration.snapshot.profile.definition.model !==
          "gazebo_x3"
        )
          throw new TaskAdmissionError(409, "TASK_CAPABILITY_UNSUPPORTED");
        const snapshot = readiness.configuration.snapshot;
        if (snapshot.ai.status === "UNKNOWN")
          throw new TaskAdmissionError(409, "TASK_MODEL_VERSION_UNKNOWN");
        const [configuration] = await tx.execute<{ current: boolean }>(
          sql`SELECT task_configuration_current(${deviceId}, ${readiness.configuration.configurationId}, ${createdAt.toISOString()}::timestamptz) AS current`,
        );
        if (!configuration?.current)
          throw new TaskAdmissionError(409, "ROS_CONFIGURATION_UNAVAILABLE");
        // Publish failures do not prove non-delivery before the command expires.
        const [legacy] = await tx
          .select({ id: commands.commandId })
          .from(commands)
          .leftJoin(
            rosCommandTargets,
            eq(rosCommandTargets.commandId, commands.commandId),
          )
          .where(
            and(
              eq(commands.deviceId, deviceId),
              sql`${rosCommandTargets.commandId} IS NULL AND ${commands.expiresAt} > ${createdAt.toISOString()}::timestamptz`,
            ),
          )
          .limit(1);
        if (legacy)
          throw new TaskAdmissionError(409, "DEVICE_RESERVED_FOR_COMMAND");
        const taskId = randomUUID(),
          attemptId = randomUUID(),
          commandId = randomUUID();
        const executionContextId = randomUUID();
        const reservationId = randomUUID();
        const expiresAt = new Date(createdAt.getTime() + 30_000);
        const deadline = new Date(
          createdAt.getTime() +
            returnHomeTaskDefinition.constraints.wallDeadlineMs,
        );
        const definition = {
          ...returnHomeTaskDefinition,
          home: {
            homeId: snapshot.homeId,
            frameId: snapshot.namespace.slice(1) + "/map",
            worldInstanceId: snapshot.serverInstanceId,
          },
        };
        await tx.insert(tasks).values({
          taskId,
          deviceId,
          idempotencyKey,
          requestHash,
          definition,
          definitionHash: bridgeDigest(definition),
          status: "QUEUED",
          createdAt,
          deadline,
        });
        const [reservation] = await tx
          .insert(taskReservations)
          .values({ deviceId, taskId, reservationId, fence: 1n })
          .onConflictDoUpdate({
            target: taskReservations.deviceId,
            set: {
              taskId,
              reservationId,
              fence: sql`${taskReservations.fence} + 1`,
            },
          })
          .returning({ fence: taskReservations.fence });
        const command = { deviceId, type, commandId, createdAt, expiresAt };
        await tx.insert(commands).values(command);
        const payload = (await reserveRosCommand(tx, command, readiness))!;
        await tx.insert(taskAttempts).values({
          taskId,
          attemptId,
          commandId,
          attemptNumber: 1,
          reservationId,
          reservationFence: reservation!.fence,
          serverInstanceId: snapshot.serverInstanceId,
          status: "PREPARED",
          createdAt,
          startDeadline: expiresAt,
          resultDeadline: new Date(payload.resultDeadline),
        });
        await tx.insert(taskExecutionContexts).values({
          executionContextId,
          attemptId,
          desired: readiness.head.desiredId
            ? {
                status: "PINNED",
                configurationId: readiness.head.desiredId,
                revision: readiness.head.desiredRevision,
              }
            : { status: "UNSET" },
        });
        await tx.insert(commandOutbox).values({
          commandId,
          topic: createCommandsTopic(deviceId),
          payload: JSON.stringify(payload),
          createdAt,
          expiresAt,
          nextAttemptAt: createdAt,
        });
        await appendTaskEvent(tx, taskId, attemptId, 1, "ACCEPTED", createdAt, {
          commandId,
          executionContextId,
        });
        await appendAudit(tx, {
          action: "task.accepted",
          targetKind: "task",
          targetId: taskId,
          commandId,
          metadata: { commandType: type, afterStatus: "QUEUED" },
        });
        return (await find(tx, taskId))!;
      });
    },
    find(taskId: string) {
      return find(db, taskId);
    },
    async reconcile() {
      const pending = await db
        .select({ deviceId: tasks.deviceId, taskId: tasks.taskId })
        .from(tasks)
        .where(inArray(tasks.status, ["QUEUED", "RUNNING", "EVALUATING"]))
        .orderBy(asc(tasks.deadline), asc(tasks.taskId));
      for (const task of pending)
        await db.transaction((tx) => reconcileTask(tx, task, now));
    },
  };
}

async function reconcileTask(
  tx: Transaction,
  candidate: { deviceId: string; taskId: string },
  now: () => Date,
) {
  await tx
    .select({ id: devices.deviceId })
    .from(devices)
    .where(eq(devices.deviceId, candidate.deviceId))
    .for("update");
  const [task] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.taskId, candidate.taskId));
  if (!task || !["QUEUED", "RUNNING", "EVALUATING"].includes(task.status))
    return;
  const [attempt] = await tx
    .select()
    .from(taskAttempts)
    .where(eq(taskAttempts.taskId, task.taskId))
    .orderBy(desc(taskAttempts.attemptNumber))
    .limit(1);
  if (!attempt) return;
  const ownsReservation = and(
    eq(taskReservations.deviceId, task.deviceId),
    eq(taskReservations.taskId, task.taskId),
    eq(taskReservations.reservationId, attempt.reservationId),
    eq(taskReservations.fence, attempt.reservationFence),
  );
  const [reservation] = await tx
    .select({ id: taskReservations.reservationId })
    .from(taskReservations)
    .where(ownsReservation);
  if (!reservation) return;
  const [lock] = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`command-outbox:${attempt.commandId}`},0)) AS locked`,
  );
  if (!lock?.locked) return; // A live publisher may already have made the send visible.
  const [row] = await tx
    .select({
      cmd: commands,
      delivery: commandOutbox,
      target: rosCommandTargets,
      configurationReportConflictEventIds: sql<
        string[]
      >`task_configuration_conflict_event_ids(${rosCommandTargets.commandId})`,
    })
    .from(commands)
    .innerJoin(commandOutbox, eq(commandOutbox.commandId, commands.commandId))
    .innerJoin(
      rosCommandTargets,
      eq(rosCommandTargets.commandId, commands.commandId),
    )
    .where(eq(commands.commandId, attempt.commandId));
  if (!row) return;
  const at = now();
  const execution = row.cmd.executionStatus;
  const configurationConflict =
    row.configurationReportConflictEventIds.length > 0;
  const unsent =
    row.delivery.attempts === 0 &&
    !row.delivery.publishedAt &&
    !row.cmd.sentAt &&
    !row.target.goalId &&
    !row.target.acceptedAt &&
    !row.target.conflicted &&
    !configurationConflict &&
    execution === "NOT_REPORTED" &&
    ["PENDING", "EXPIRED"].includes(row.cmd.status);
  let status = task.status,
    attemptStatus = attempt.status;
  let outcome = task.outcome;
  let reason: string = execution;
  if (unsent && at >= attempt.startDeadline) {
    status = "FAILED";
    outcome = "FAILED";
    attemptStatus = "FAILED";
    reason = "EXPIRED_BEFORE_SEND";
    await tx
      .update(commands)
      .set({ status: "EXPIRED", expiredAt: at })
      .where(eq(commands.commandId, attempt.commandId));
    await tx
      .update(commandOutbox)
      .set({ state: "EXPIRED", updatedAt: at })
      .where(eq(commandOutbox.commandId, attempt.commandId));
    await tx
      .update(rosCommandTargets)
      .set({ notStarted: true })
      .where(eq(rosCommandTargets.commandId, attempt.commandId));
    await tx
      .update(taskReservations)
      .set({ taskId: null })
      .where(ownsReservation);
  } else if (
    configurationConflict ||
    row.target.conflicted ||
    execution === "UNCERTAIN" ||
    at >= task.deadline ||
    (at >= attempt.resultDeadline &&
      ["NOT_REPORTED", "RUNNING"].includes(execution))
  ) {
    status = "WAITING_FOR_HUMAN";
    outcome = "UNCERTAIN";
    attemptStatus = "UNCERTAIN";
    reason = configurationConflict
      ? "CONFIGURATION_REPORT_CONFLICT"
      : row.target.conflicted
        ? "EVIDENCE_CONFLICT"
        : execution === "UNCERTAIN"
          ? execution
          : "DEADLINE_UNRESOLVED";
  } else if (
    ["SUCCEEDED", "FAILED", "CANCELLED", "REJECTED"].includes(execution)
  ) {
    status = "EVALUATING";
    attemptStatus = execution === "REJECTED" ? "REJECTED" : "EVALUATING";
  } else if (execution === "RUNNING") {
    status = "RUNNING";
    attemptStatus = "RUNNING";
  } else if (!unsent && attempt.status === "PREPARED") {
    attemptStatus = "DISPATCHING";
    reason = "DELIVERY_STARTED";
  }
  if (status === task.status && attemptStatus === attempt.status) return;
  const revision = task.revision + 1;
  await tx
    .update(tasks)
    .set({ status, outcome, revision })
    .where(eq(tasks.taskId, task.taskId));
  await tx
    .update(taskAttempts)
    .set({ status: attemptStatus })
    .where(eq(taskAttempts.attemptId, attempt.attemptId));
  await appendTaskEvent(
    tx,
    task.taskId,
    attempt.attemptId,
    revision,
    "STATE_CHANGED",
    at,
    {
      status,
      attemptStatus,
      reason,
      ...(configurationConflict && {
        configurationReportConflictEventIds:
          row.configurationReportConflictEventIds,
      }),
    },
  );
  await appendAudit(tx, {
    action: "task.state_changed",
    targetKind: "task",
    targetId: task.taskId,
    commandId: attempt.commandId,
    system: "task-worker",
    metadata: { beforeStatus: task.status, afterStatus: status, reason },
  });
}
