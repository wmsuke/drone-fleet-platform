import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  auditLogs,
  auditContext,
  bridgeDigest,
  bridgeActionEvents,
  bridgeCommandConfigurations,
  bridgeHealthEvents,
  commandOutbox,
  commands,
  createBridgeRepository,
  createDatabase,
  createTaskRepository,
  devices,
  groups,
  groupMemberships,
  otaDeployments,
  otaReservations,
  otaStages,
  otaTargets,
  releases,
  rosCommandTargets,
  rosObservations,
  taskAttempts,
  taskEvaluations,
  taskEvents,
  taskExecutionContexts,
  taskReservations,
  tasks,
} from "@drone-fleet/database";
import {
  bridgeConfigurationEventSchema,
  bridgeActionEventSchema,
  bridgeHealthEventSchema,
  createCommandsTopic,
} from "@drone-fleet/protocol";
import { report } from "../../../packages/protocol/test/fixtures/bridge.mjs";
import { healthMessage } from "../../../packages/protocol/test/fixtures/bridge-health.mjs";
import { buildApi } from "../src/app.js";
import { createCommandOutbox } from "../src/command-outbox.js";
import { createCommandRepository } from "../src/command-repository.js";
import { createCommandService } from "../src/command-service.js";
import { createDeploymentRepository } from "../src/deployment-repository.js";
import { createFleetOperationRepository } from "../src/fleet-operation-repository.js";
import { createDeviceRepository } from "../src/repository.js";

const enabled = process.env.DATABASE_INTEGRATION === "true";
const database = enabled ? createDatabase() : undefined;

describe.skipIf(!enabled)("Task admission with PostgreSQL", () => {
  const db = database?.db as ReturnType<typeof createDatabase>["db"];
  const ids: string[] = [];
  const apps: ReturnType<typeof buildApi>[] = [];
  const groupIds: string[] = [];
  const otaDeploymentIds: string[] = [];
  beforeAll(async () => {
    await migrate(db, {
      migrationsFolder: fileURLToPath(
        new URL("../../../packages/database/drizzle", import.meta.url),
      ),
    });
  });
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
    for (const group of groupIds.splice(0)) {
      await db
        .delete(groupMemberships)
        .where(eq(groupMemberships.groupId, group));
      await db.delete(groups).where(eq(groups.groupId, group));
    }
    for (const id of ids.splice(0)) {
      const ownTasks = (
        await db
          .select({ id: tasks.taskId })
          .from(tasks)
          .where(eq(tasks.deviceId, id))
      ).map((r) => r.id);
      if (ownTasks.length) {
        const attempts = db
          .select({ id: taskAttempts.attemptId })
          .from(taskAttempts)
          .where(inArray(taskAttempts.taskId, ownTasks));
        await db
          .delete(taskEvaluations)
          .where(inArray(taskEvaluations.attemptId, attempts));
        await db
          .delete(taskExecutionContexts)
          .where(inArray(taskExecutionContexts.attemptId, attempts));
        await db.delete(taskEvents).where(inArray(taskEvents.taskId, ownTasks));
        await db
          .delete(taskAttempts)
          .where(inArray(taskAttempts.taskId, ownTasks));
      }
      await db
        .delete(taskReservations)
        .where(eq(taskReservations.deviceId, id));
      await db.delete(tasks).where(eq(tasks.deviceId, id));
      await db
        .delete(rosCommandTargets)
        .where(eq(rosCommandTargets.deviceId, id));
      await db
        .delete(bridgeCommandConfigurations)
        .where(
          inArray(
            bridgeCommandConfigurations.commandId,
            db
              .select({ id: commands.commandId })
              .from(commands)
              .where(eq(commands.deviceId, id)),
          ),
        );
      await db
        .delete(bridgeActionEvents)
        .where(eq(bridgeActionEvents.deviceId, id));
      await db.delete(commands).where(eq(commands.deviceId, id));
      await db.delete(otaReservations).where(eq(otaReservations.deviceId, id));
      await db.delete(otaTargets).where(eq(otaTargets.deviceId, id));
      await db
        .delete(bridgeHealthEvents)
        .where(eq(bridgeHealthEvents.deviceId, id));
      await db.delete(devices).where(eq(devices.deviceId, id));
    }
    for (const deploymentId of otaDeploymentIds.splice(0)) {
      await db
        .delete(otaStages)
        .where(eq(otaStages.deploymentId, deploymentId));
      await db
        .delete(otaDeployments)
        .where(eq(otaDeployments.deploymentId, deploymentId));
    }
  });
  afterAll(async () => {
    await database!.client.end();
  });

  async function fixture(
    ai: unknown = { status: "NOT_APPLICABLE", reason: "NOT_USED" },
  ) {
    const deviceId = `task-${randomUUID().slice(0, 8)}`;
    ids.push(deviceId);
    const bridge = createBridgeRepository(db);
    const clock = { value: new Date() };
    const now = () => clock.value;
    const repo = createTaskRepository(db, now);
    const command = createCommandRepository(db);
    const openApi = (taskAdmissionEnabled?: boolean) =>
      buildApi(
        createDeviceRepository(db),
        createCommandService(command, randomUUID, now),
        {
          taskRepository: repo,
          taskAdmissionEnabled,
          auditDatabase: db,
          fleetOperationRepository: createFleetOperationRepository(db),
          deploymentRepository: createDeploymentRepository(db, {
            directory: "/unused",
            trustStorePath: "/unused",
          }),
        },
      );
    const api = openApi(true);
    apps.push(api);
    const raw = report(bridgeDigest, deviceId);
    const definition = {
      ...raw.configuration.profile.definition,
      profileId: "gazebo-x3-return-home",
      version: "1.2.0",
      model: "gazebo_x3",
      mode: "SIM_VELOCITY_CONTROL",
      homeDefinition: "SIM_HOVER_REGISTERED_POSE",
    };
    raw.configuration.profile = {
      definition,
      digest: bridgeDigest(definition),
    };
    raw.configuration.adapter.id = "gazebo-x3";
    raw.configuration.adapter.version = "1.0.0";
    raw.configuration.bridge.version = "0.5.0";
    raw.configuration.serverInstanceId = randomUUID();
    raw.configuration.ai = ai;
    raw.configurationId = bridgeDigest(raw.configuration);
    const journalId = randomUUID();
    let sequence = 0;
    async function configurationReport(
      configuration = raw.configuration,
      configurationRevision = 1,
    ) {
      const at = new Date(now().getTime() - 500);
      return bridgeConfigurationEventSchema.parse({
        ...raw,
        configuration,
        configurationId: bridgeDigest(configuration),
        configurationRevision,
        schemaVersion: 2,
        journalId,
        eventId: randomUUID(),
        timestamp: at.toISOString(),
        sequence: ++sequence,
        reportSequence: sequence,
      });
    }
    async function refresh() {
      const message = await configurationReport();
      const at = new Date(message.timestamp);
      await bridge.save(message, at);
      const q = {
        reason: "VALID" as const,
        stamp: { sec: 10, nanosec: 0 },
        timeDomain: "ROS" as const,
        clockEpoch: 0,
        receivedAt: at.toISOString(),
      };
      await db
        .update(devices)
        .set({ connectionStatus: "ONLINE", lastReceivedAt: at })
        .where(eq(devices.deviceId, deviceId));
      await db.insert(rosObservations).values({
        deviceId,
        sessionId: randomUUID(),
        sequence: 0,
        deviceTimestamp: at,
        receivedAt: at,
        isRetained: false,
        payload: {
          source: "ROS2",
          battery: 80,
          temperature: null,
          flightStatus: "HOLD",
          diagnostics: [],
          diagnosticsTruncated: false,
          position: {
            kind: "LOCAL",
            frameId: raw.configuration.namespace.slice(1) + "/map",
            convention: "ENU",
            unit: "m",
            pose: { x: 0, y: 0, z: 1 },
            velocity: null,
          },
          quality: {
            battery: q,
            temperature: q,
            position: q,
            flightStatus: q,
            diagnostics: q,
          },
        },
      });
      await bridge.save(
        bridgeHealthEventSchema.parse({
          ...healthMessage,
          deviceId,
          journalId,
          eventId: randomUUID(),
          sequence: ++sequence,
          configurationId: raw.configurationId,
          timestamp: at.toISOString(),
          serverInstanceId: raw.configuration.serverInstanceId,
          ready: true,
          reason: "READY",
          rosAvailable: true,
          observationsFresh: true,
        }),
        at,
      );
      return message;
    }
    await refresh();
    const request = {
      schemaVersion: 1,
      type: "RETURN_HOME",
      deviceId,
    } as const;
    const post = (key = randomUUID(), payload: unknown = request) =>
      api.inject({
        method: "POST",
        url: "/tasks",
        headers: { "Idempotency-Key": key },
        payload: payload as object,
      });
    return {
      api,
      openApi,
      repo,
      request,
      post,
      clock,
      refresh,
      deviceId,
      command,
      bridge,
      raw,
      journalId,
      configurationReport,
    };
  }

  it("retains the expected configuration and independently binds real start evidence for evaluation", async () => {
    const f = await fixture();
    const configurationId = f.raw.configurationId;
    await f.bridge.desired(f.deviceId, 1, configurationId);
    const response = await f.post();
    expect(response.statusCode, response.body).toBe(202);
    const task = response.json();
    const attempt = task.attempts[0];
    expect(attempt.executionContext).toMatchObject({
      desired: { status: "PINNED", configurationId, revision: 1 },
      expected: { configurationId },
      applied: null,
      model: { status: "NOT_APPLICABLE", reason: "NOT_USED" },
      modelRefs: [],
    });
    const updatedConfig = {
      ...f.raw.configuration,
      serverInstanceId: randomUUID(),
    };
    const updatedId = bridgeDigest(updatedConfig);
    await expect(f.bridge.desired(f.deviceId, 2, updatedId)).rejects.toThrow(
      "ACTIVE_EXECUTION",
    );

    f.clock.value = new Date(f.clock.value.getTime() + 4000);
    const freshReport = await f.refresh();
    const other = await fixture();
    const otherReport = await other.refresh();
    expect(
      await other.bridge.save(
        { ...otherReport, sessionId: randomUUID() },
        other.clock.value,
      ),
    ).toBeNull();
    const startedAt = f.clock.value.toISOString();
    const evidence = bridgeActionEventSchema.parse({
      schemaVersion: 1,
      kind: "FEEDBACK",
      reason: "FEEDBACK",
      deviceId: f.deviceId,
      commandId: attempt.commandId,
      eventId: randomUUID(),
      goalId: randomUUID(),
      sequence: 99,
      sessionId: randomUUID(),
      journalId: f.journalId,
      configurationId,
      serverInstanceId: f.raw.configuration.serverInstanceId,
      timestamp: startedAt,
      startedAt,
      distanceMm: 42,
    });
    await f.bridge.save(evidence, f.clock.value);
    await f.bridge.save(evidence, f.clock.value);
    const stored = await f.bridge.executionState(attempt.commandId);
    expect(
      stored?.events[0]?.disposition,
      JSON.stringify(stored?.events[0]),
    ).toBe("APPLIED");
    await f.repo.reconcile();
    const running = (
      await f.api.inject({ url: `/tasks/${task.taskId}` })
    ).json();
    const context = running.attempts[0].executionContext;
    expect(context.expected).toEqual(attempt.executionContext.expected);
    expect(context.applied).toMatchObject({
      configurationId,
      reportEventId: freshReport.eventId,
      reportHash: bridgeDigest(freshReport),
      startEventId: evidence.eventId,
      startEventHash: bridgeDigest(evidence),
      startedAt,
      goalId: evidence.goalId,
    });
    expect(context.applied.reportEventId).not.toBe(
      context.expected.reportEventId,
    );
    const evaluation = {
      evaluationId: randomUUID(),
      attemptId: attempt.attemptId,
      executionContextId: attempt.executionContextId,
      evaluationKey: "a".repeat(64),
      outcome: "NEEDS_ASSESSMENT",
      evaluator: context.evaluatorRef,
      evidence: {
        eventId: evidence.eventId,
        payloadHash: bridgeDigest(evidence),
      },
      predicates: { stopped: "UNKNOWN" as const },
      evaluatedAt: f.clock.value,
    };
    await other.refresh();
    const otherTask = (await other.post()).json();
    await expect(
      db.insert(taskEvaluations).values({
        ...evaluation,
        executionContextId: otherTask.attempts[0].executionContextId,
      }),
    ).rejects.toThrow();
    await db.insert(taskEvaluations).values(evaluation);
    await expect(
      db
        .update(taskExecutionContexts)
        .set({ desired: { status: "UNSET" } })
        .where(eq(taskExecutionContexts.attemptId, attempt.attemptId)),
    ).rejects.toThrow();
    await expect(
      db
        .update(taskEvaluations)
        .set({ outcome: "PASS" })
        .where(eq(taskEvaluations.evaluationId, evaluation.evaluationId)),
    ).rejects.toThrow();

    // Allow a later deployment only after the existing execution is stopped.
    await db
      .update(rosCommandTargets)
      .set({ stopConfirmed: true })
      .where(eq(rosCommandTargets.commandId, attempt.commandId));
    await db
      .update(bridgeCommandConfigurations)
      .set({ stopConfirmed: true })
      .where(eq(bridgeCommandConfigurations.commandId, attempt.commandId));
    await f.bridge.desired(f.deviceId, 2, updatedId);
    const nextReport = await f.configurationReport(updatedConfig, 2);
    await f.bridge.save(nextReport, f.clock.value);
    expect((await f.bridge.get(f.deviceId))?.reported?.configurationId).toBe(
      updatedId,
    );
    const read = (await f.api.inject({ url: `/tasks/${task.taskId}` })).json();
    expect(read.attempts[0].executionContext).toEqual(context);
    expect(read.attempts[0].evaluations).toEqual([
      { ...evaluation, supersedes: null, evaluatedAt: startedAt },
    ]);
  });

  it.each(["before-start", "running", "evaluating"] as const)(
    "keeps a Task reserved after a referenced report conflicts in %s",
    async (stage) => {
      const f = await fixture();
      const expected = await f.refresh();
      const task = (await f.post()).json();
      const [attempt] = task.attempts;
      f.clock.value = new Date(f.clock.value.getTime() + 4000);
      const applied = await f.refresh();
      const report = stage === "before-start" ? expected : applied;
      const startedAt = f.clock.value.toISOString();
      const identity = {
        commandId: attempt.commandId,
        deviceId: f.deviceId,
        goalId: randomUUID(),
        sessionId: randomUUID(),
        journalId: f.journalId,
        configurationId: report.configurationId,
        serverInstanceId: f.raw.configuration.serverInstanceId,
        startedAt,
        timestamp: startedAt,
      };
      const feedback = bridgeActionEventSchema.parse({
        ...identity,
        schemaVersion: 1,
        eventId: randomUUID(),
        sequence: 99,
        kind: "FEEDBACK",
        reason: "FEEDBACK",
        distanceMm: 42,
      });
      const frame = f.raw.configuration.namespace.slice(1) + "/map";
      const zero = { x: 0, y: 0, z: 0 };
      const result = bridgeActionEventSchema.parse({
        ...identity,
        schemaVersion: 2,
        eventId: randomUUID(),
        sequence: 100,
        kind: "EXECUTION",
        status: "SUCCEEDED",
        reason: "HOME_REACHED",
        result: {
          cdr: "dW5pdA==",
          hash: createHash("sha256").update("unit").digest("hex"),
          rosStatus: 4,
          started: true,
          startedAt,
          finishedAt: startedAt,
          homeId: f.raw.configuration.homeId,
          poseFrame: frame,
          velocityFrame: frame,
          poseMm: zero,
          velocityMmPerSecond: zero,
          homeDistanceMm: 0,
          speedMmPerSecond: 0,
          stableDurationMs: 1000,
          observation: {
            timeDomain: "ROS",
            sourceNs: 10000000000,
            worldInstanceId: identity.serverInstanceId,
          },
        },
      });
      const evaluation = {
        evaluationId: randomUUID(),
        attemptId: attempt.attemptId,
        executionContextId: attempt.executionContextId,
        evaluationKey: "a".repeat(64),
        outcome: "NEEDS_ASSESSMENT",
        evaluator: {},
        evidence: {},
        predicates: {},
        evaluatedAt: f.clock.value,
      };
      if (stage !== "before-start")
        await f.bridge.save(feedback, f.clock.value);
      if (stage === "evaluating") {
        await f.bridge.save(result, f.clock.value);
        await db.insert(taskEvaluations).values(evaluation);
      }
      await f.repo.reconcile();
      const before = (
        await f.api.inject({ url: `/tasks/${task.taskId}` })
      ).json();
      expect(before.status).toBe(
        {
          "before-start": "QUEUED",
          running: "RUNNING",
          evaluating: "EVALUATING",
        }[stage],
      );
      expect(await f.bridge.save(report, f.clock.value)).toMatchObject({
        eventId: report.eventId,
      });
      // A cross-kind reuse of the report ID must also invalidate the reference.
      const collision =
        stage === "running"
          ? { ...feedback, eventId: report.eventId }
          : { ...report, sessionId: randomUUID() };
      expect(await f.bridge.save(collision, f.clock.value)).toBeNull();
      await f.refresh();
      const publish = vi.fn(async () => {});
      await createCommandOutbox(
        database!.client,
        publish,
        undefined,
        () => f.clock.value,
      ).runOnce();
      expect(publish).not.toHaveBeenCalled();
      if (stage === "running") {
        await f.bridge.save(result, f.clock.value);
        const execution = await f.bridge.executionState(attempt.commandId);
        expect(
          execution?.events.find((event) => event.eventId === result.eventId)
            ?.disposition,
        ).toBe("CONFLICT");
        expect(execution?.command.executionStatus).toBe("RUNNING");
      }
      if (stage === "before-start") {
        f.clock.value = new Date(attempt.startDeadline);
      }
      await f.repo.reconcile();
      const after = (
        await f.api.inject({ url: `/tasks/${task.taskId}` })
      ).json();
      expect(after).toMatchObject({
        status: "WAITING_FOR_HUMAN",
        outcome: "UNCERTAIN",
        attempts: [
          {
            status: "UNCERTAIN",
            configurationReportConflictEventIds: [report.eventId],
          },
        ],
      });
      expect(after.attempts[0].executionContext).toEqual(
        before.attempts[0].executionContext,
      );
      expect(after.attempts[0].evaluations).toEqual(
        before.attempts[0].evaluations,
      );
      expect(
        after.attempts[0].evaluations.map(
          (entry: typeof evaluation) => entry.evaluationId,
        ),
      ).toEqual(stage === "evaluating" ? [evaluation.evaluationId] : []);
      expect((await f.post()).json()).toEqual({
        error: "DEVICE_RESERVED_FOR_TASK",
      });
      const transitions = await db
        .select()
        .from(taskEvents)
        .where(eq(taskEvents.taskId, task.taskId));
      expect(transitions).toContainEqual(
        expect.objectContaining({
          kind: "STATE_CHANGED",
          detail: expect.objectContaining({
            reason: "CONFIGURATION_REPORT_CONFLICT",
            configurationReportConflictEventIds: [report.eventId],
          }),
        }),
      );
      await expect(
        db.insert(taskEvaluations).values({
          ...evaluation,
          evaluationId: randomUUID(),
          evaluationKey: "b".repeat(64),
        }),
      ).rejects.toMatchObject({
        cause: {
          code: "23514",
          message: "task configuration report is conflicted",
        },
      });
    },
  );

  it("refuses unknown model identity instead of assuming AI was unused", async () => {
    const f = await fixture({
      status: "UNKNOWN",
      reason: "VERSION_UNREPORTED",
    });
    const response = await f.post();
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "TASK_MODEL_VERSION_UNKNOWN" });
    expect(
      await db.select().from(tasks).where(eq(tasks.deviceId, f.deviceId)),
    ).toEqual([]);
  });

  it("blocks publication on expired and conflicting configuration reports", async () => {
    const f = await fixture();
    const task = (await f.post()).json();
    const attempt = task.attempts[0];
    const publish = vi.fn(async () => {});
    const outbox = createCommandOutbox(
      database!.client,
      publish,
      undefined,
      () => f.clock.value,
    );
    f.clock.value = new Date(f.clock.value.getTime() + 15000);
    await outbox.runOnce();
    expect(publish).not.toHaveBeenCalled();

    const fresh = await f.refresh();
    expect(
      await f.bridge.save({ ...fresh, sessionId: randomUUID() }, f.clock.value),
    ).toBeNull();
    await outbox.runOnce();
    expect(publish).not.toHaveBeenCalled();
    await f.refresh();
    const replacement = await f.configurationReport(
      { ...f.raw.configuration, serverInstanceId: randomUUID() },
      2,
    );
    await f.bridge.save(replacement, f.clock.value);
    expect((await f.bridge.history(f.deviceId, 1))[0]?.disposition).toBe(
      "ACTIVE_EXECUTION",
    );
    await outbox.runOnce();
    expect(publish).not.toHaveBeenCalled();
    expect(
      (
        await db
          .select()
          .from(commandOutbox)
          .where(eq(commandOutbox.commandId, attempt.commandId))
      )[0]?.attempts,
    ).toBe(0);

    await f.refresh();
    await outbox.runOnce();
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("accepts parallel replay once and returns immutable definition and attempt history", async () => {
    const f = await fixture();
    const key = randomUUID();
    const results = await Promise.all([
      f.post(key),
      f.post(key.toUpperCase()),
      f.post(key),
    ]);
    expect(
      results.map((r) => r.statusCode),
      results[0]!.body,
    ).toEqual([202, 202, 202]);
    const task = results[0]!.json();
    expect(results[1]!.json()).toEqual(task);
    expect(results[2]!.json()).toEqual(task);
    expect(task).toMatchObject({
      status: "QUEUED",
      outcome: null,
      attempts: [{ status: "PREPARED", goalId: null }],
    });
    expect(results[0]!.headers.location).toBe(`/tasks/${task.taskId}`);
    expect(
      (
        await f.api.inject({ method: "GET", url: `/tasks/${task.taskId}` })
      ).json(),
    ).toEqual(task);
    expect(
      (await f.post(key, { ...f.request, deviceId: "another" })).json(),
    ).toEqual({ error: "IDEMPOTENCY_CONFLICT" });
    expect((await f.post(key, { ...f.request, extra: true })).statusCode).toBe(
      400,
    );
    expect((await f.post("not-a-uuid")).statusCode).toBe(400);
    const [wire] = await db
      .select()
      .from(commandOutbox)
      .where(eq(commandOutbox.commandId, task.attempts[0].commandId));
    expect(JSON.parse(wire!.payload)).toMatchObject({
      schemaVersion: 3,
      targetKind: "ROS2",
      commandId: task.attempts[0].commandId,
    });
    expect(
      await db
        .select()
        .from(taskEvents)
        .where(eq(taskEvents.taskId, task.taskId)),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, task.taskId)),
    ).toHaveLength(1);
    await expect(
      db
        .update(tasks)
        .set({ definitionHash: "0".repeat(64) })
        .where(eq(tasks.taskId, task.taskId)),
    ).rejects.toThrow();
  });

  it("serializes different keys and blocks direct command, fleet command and OTA admission", async () => {
    const f = await fixture();
    const results = await Promise.all([f.post(), f.post()]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([202, 409]);
    expect(results.find((r) => r.statusCode === 409)?.json()).toEqual({
      error: "DEVICE_RESERVED_FOR_TASK",
    });
    const groupId = randomUUID();
    groupIds.push(groupId);
    await db.insert(groups).values({ groupId, name: "Task Admission" });
    await db.insert(groupMemberships).values({ groupId, deviceId: f.deviceId });
    const common = {
      method: "POST" as const,
      headers: { "Idempotency-Key": randomUUID() },
    };
    const responses = await Promise.all([
      f.api.inject({
        ...common,
        url: `/devices/${f.deviceId}/commands`,
        payload: { type: "RETURN_HOME" },
      }),
      f.api.inject({
        ...common,
        url: "/fleet-operations",
        payload: { type: "RETURN_HOME", groupId },
      }),
      f.api.inject({
        ...common,
        url: "/deployments",
        payload: { releaseId: randomUUID(), deviceIds: [f.deviceId] },
      }),
    ]);
    expect(responses.map((r) => r.statusCode)).toEqual([409, 409, 409]);
    expect(responses.map((r) => r.json().error)).toEqual(
      Array(3).fill("DEVICE_RESERVED_FOR_TASK"),
    );
    expect(
      await db.select().from(commands).where(eq(commands.deviceId, f.deviceId)),
    ).toHaveLength(1);
  });

  it("rejects an existing ROS command or OTA reservation", async () => {
    const f = await fixture();
    await f.command.createPending({
      deviceId: f.deviceId,
      commandId: randomUUID(),
      type: "RETURN_HOME",
      createdAt: f.clock.value,
      expiresAt: new Date(f.clock.value.getTime() + 30000),
    });
    expect((await f.post()).json()).toEqual({
      error: "ROS_EXECUTION_UNRESOLVED",
    });
    const other = await fixture();
    const releaseId = randomUUID(),
      deploymentId = randomUUID(),
      stageId = randomUUID(),
      targetId = randomUUID();
    otaDeploymentIds.push(deploymentId);
    await db.insert(releases).values({
      releaseId,
      application: "test-task",
      version: releaseId,
      platform: "linux-arm64",
      digest: "a".repeat(64),
      envelope: {},
    });
    await db.insert(otaDeployments).values({
      deploymentId,
      releaseId,
      idempotencyKey: deploymentId,
      idempotencyScope: "anonymous",
      requestHash: "b".repeat(64),
      request: {},
      releaseSnapshot: {},
      policy: {},
      targetCount: 1,
      createdAt: new Date(0),
    });
    await db.insert(otaStages).values({
      stageId,
      deploymentId,
      position: 0,
      status: "PENDING",
      deviceIds: [other.deviceId],
    });
    await db.insert(otaTargets).values({
      targetId,
      deploymentId,
      stageId,
      deviceId: other.deviceId,
      snapshot: {},
    });
    await db
      .insert(otaReservations)
      .values({ targetId, deviceId: other.deviceId });
    expect((await other.post()).json()).toEqual({
      error: "DEVICE_RESERVED_FOR_OTA",
    });
  });

  it("admits only one concurrent Task or direct command for the same device", async () => {
    const f = await fixture();
    const responses = await Promise.all([
      f.post(),
      f.api.inject({
        method: "POST",
        url: `/devices/${f.deviceId}/commands`,
        payload: { type: "RETURN_HOME" },
      }),
    ]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([202, 409]);
    expect(
      await db.select().from(commands).where(eq(commands.deviceId, f.deviceId)),
    ).toHaveLength(1);
  });

  it("holds the delivery window for a failed legacy command with unconfirmed delivery", async () => {
    const f = await fixture();
    const commandId = randomUUID();
    const createdAt = new Date(f.clock.value.getTime() - 10_000);
    const expiresAt = new Date(createdAt.getTime() + 30_000);
    const topic = createCommandsTopic(f.deviceId);
    await db.insert(commands).values({
      commandId,
      deviceId: f.deviceId,
      type: "RETURN_HOME",
      status: "FAILED",
      createdAt,
      expiresAt,
    });
    await db.insert(commandOutbox).values({
      commandId,
      topic,
      createdAt,
      expiresAt,
      nextAttemptAt: f.clock.value,
      state: "FAILED",
      attempts: 3,
      failures: 3,
      publishedAt: null,
      payload: JSON.stringify({
        schemaVersion: 2,
        commandId,
        deviceId: f.deviceId,
        type: "RETURN_HOME",
        timestamp: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      }),
    });
    const key = randomUUID();
    const refused = await f.post(key);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: "DEVICE_RESERVED_FOR_COMMAND" });
    expect(
      await db.select().from(tasks).where(eq(tasks.deviceId, f.deviceId)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(taskReservations)
        .where(eq(taskReservations.deviceId, f.deviceId)),
    ).toHaveLength(0);
    const deliveries = await db
      .select({ commandId: commandOutbox.commandId })
      .from(commandOutbox)
      .where(eq(commandOutbox.topic, topic));
    expect(deliveries).toEqual([{ commandId }]);
    f.clock.value = expiresAt;
    await f.refresh();
    const accepted = await f.post(key);
    expect(accepted.statusCode, accepted.body).toBe(202);
    expect(accepted.json().attempts[0].commandId).not.toBe(commandId);
  });

  it("tracks the original goal and sends a ROS result to evaluation without releasing the Task", async () => {
    const f = await fixture();
    const task = (await f.post()).json();
    const [{ commandId }] = task.attempts;
    const goalId = randomUUID();
    await db
      .update(rosCommandTargets)
      .set({ goalId })
      .where(eq(rosCommandTargets.commandId, commandId));
    await db
      .update(commands)
      .set({
        executionStatus: "RUNNING",
        executionStartedAt: f.clock.value,
        executionStartedReceivedAt: f.clock.value,
      })
      .where(eq(commands.commandId, commandId));
    await f.repo.reconcile();
    expect(await f.repo.find(task.taskId)).toMatchObject({
      status: "RUNNING",
      attempts: [{ goalId, status: "RUNNING" }],
    });
    await db
      .update(commands)
      .set({
        executionStatus: "SUCCEEDED",
        executionResultAt: f.clock.value,
        executionResultReceivedAt: f.clock.value,
      })
      .where(eq(commands.commandId, commandId));
    await f.repo.reconcile();
    expect(await f.repo.find(task.taskId)).toMatchObject({
      status: "EVALUATING",
      outcome: null,
      attempts: [
        { goalId, status: "EVALUATING", executionStatus: "SUCCEEDED" },
      ],
    });
    expect((await f.post()).json()).toEqual({
      error: "DEVICE_RESERVED_FOR_TASK",
    });
  });

  it("disables new Task admission while preserving reads, reconciliation and reservation checks", async () => {
    const f = await fixture();
    const disabled = f.openApi();
    apps.push(disabled);
    const request = {
      method: "POST" as const,
      url: "/tasks",
      headers: { "Idempotency-Key": randomUUID() },
      payload: f.request,
    };
    const refused = await disabled.inject(request);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual({ error: "TASK_ADMISSION_DISABLED" });
    expect(
      await db.select().from(tasks).where(eq(tasks.deviceId, f.deviceId)),
    ).toHaveLength(0);

    const accepted = await f.api.inject(request);
    expect(accepted.statusCode).toBe(202);
    const task = accepted.json();
    const [{ commandId }] = task.attempts;
    await db
      .update(rosCommandTargets)
      .set({ goalId: randomUUID(), stopConfirmed: true })
      .where(eq(rosCommandTargets.commandId, commandId));
    await db
      .update(commands)
      .set({
        executionStatus: "SUCCEEDED",
        executionStartedAt: f.clock.value,
        executionStartedReceivedAt: f.clock.value,
        executionResultAt: f.clock.value,
        executionResultReceivedAt: f.clock.value,
      })
      .where(eq(commands.commandId, commandId));
    await f.repo.reconcile();
    expect((await disabled.inject(request)).statusCode).toBe(503);
    const read = await disabled.inject({
      method: "GET",
      url: `/tasks/${task.taskId}`,
    });
    expect(read.json()).toMatchObject({
      taskId: task.taskId,
      status: "EVALUATING",
      outcome: null,
    });
    const ordinary = await disabled.inject({
      method: "POST",
      url: `/devices/${f.deviceId}/commands`,
      payload: { type: "RETURN_HOME" },
    });
    const deployment = await disabled.inject({
      method: "POST",
      url: "/deployments",
      headers: { "Idempotency-Key": randomUUID() },
      payload: { releaseId: randomUUID(), deviceIds: [f.deviceId] },
    });
    expect([ordinary.statusCode, deployment.statusCode]).toEqual([409, 409]);
    expect([ordinary.json().error, deployment.json().error]).toEqual(
      Array(2).fill("DEVICE_RESERVED_FOR_TASK"),
    );
    f.clock.value = new Date(task.deadline);
    await f.repo.reconcile();
    expect(
      (
        await disabled.inject({ method: "GET", url: `/tasks/${task.taskId}` })
      ).json(),
    ).toMatchObject({ status: "WAITING_FOR_HUMAN", outcome: "UNCERTAIN" });
    expect(
      (
        await db
          .select()
          .from(taskReservations)
          .where(eq(taskReservations.deviceId, f.deviceId))
      )[0]?.taskId,
    ).toBe(task.taskId);
  });

  it("rolls back the entire transaction on a failure writing the acceptance audit", async () => {
    const f = await fixture();
    const requestId = randomUUID();
    const key = randomUUID();
    await db.execute(
      sql.raw(`CREATE FUNCTION reject_test_task_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.request_id = '${requestId}'::uuid THEN RAISE EXCEPTION 'test audit failure'; END IF; RETURN NEW; END $$`),
    );
    await db.execute(
      sql`CREATE TRIGGER reject_test_task_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_test_task_audit()`,
    );
    try {
      await expect(
        auditContext.run({ requestId }, () => f.repo.create(f.request, key)),
      ).rejects.toThrow();
      expect(
        await db.select().from(tasks).where(eq(tasks.deviceId, f.deviceId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(taskReservations)
          .where(eq(taskReservations.deviceId, f.deviceId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(commands)
          .where(eq(commands.deviceId, f.deviceId)),
      ).toHaveLength(0);
    } finally {
      await db.execute(sql`DROP TRIGGER reject_test_task_audit ON audit_logs`);
      await db.execute(sql`DROP FUNCTION reject_test_task_audit()`);
    }
    expect((await f.post(key)).statusCode).toBe(202);
  });

  it("reuses attempt identity on delivery retry and holds uncertain work at its result deadline", async () => {
    const f = await fixture();
    const task = (await f.post()).json();
    const publish = vi.fn<
      (topic: string, payload: string, expiresAt: Date) => Promise<void>
    >(async () => {});
    const outbox = createCommandOutbox(
      database!.client,
      publish,
      { pollMs: 100, baseMs: 1000, maxMs: 2000, maxAttempts: 3 },
      () => f.clock.value,
      () => 0.5,
    );
    await outbox.runOnce();
    f.clock.value = new Date(f.clock.value.getTime() + 1000);
    await outbox.runOnce();
    const sends = publish.mock.calls.filter(
      ([, payload]) =>
        JSON.parse(payload).commandId === task.attempts[0].commandId,
    );
    expect(sends).toHaveLength(2);
    expect(sends[0]).toEqual(sends[1]);
    await db
      .update(commands)
      .set({ status: "ACKNOWLEDGED", acknowledgementReceivedAt: f.clock.value })
      .where(eq(commands.commandId, task.attempts[0].commandId));
    await f.repo.reconcile();
    expect(await f.repo.find(task.taskId)).toMatchObject({
      status: "QUEUED",
      attempts: [
        { commandId: task.attempts[0].commandId, status: "DISPATCHING" },
      ],
    });
    f.clock.value = new Date(task.attempts[0].resultDeadline);
    await f.repo.reconcile();
    expect(await f.repo.find(task.taskId)).toMatchObject({
      status: "WAITING_FOR_HUMAN",
      outcome: "UNCERTAIN",
      attempts: [{ status: "UNCERTAIN" }],
    });
    expect((await f.post()).json()).toEqual({
      error: "DEVICE_RESERVED_FOR_TASK",
    });
  });

  it("releases an expired unsent attempt, keeps its history, and increments the next reservation fence", async () => {
    const f = await fixture();
    const key = randomUUID();
    const task = (await f.post(key)).json();
    f.clock.value = new Date(task.attempts[0].startDeadline);
    await f.repo.reconcile();
    expect((await f.post(key)).json()).toMatchObject({
      status: "FAILED",
      outcome: "FAILED",
      attempts: [{ deliveryStatus: "EXPIRED" }],
    });
    await f.refresh();
    const next = await f.post();
    expect(next.statusCode, next.body).toBe(202);
    expect(next.json().attempts[0].commandId).not.toBe(
      task.attempts[0].commandId,
    );
    const [reservation] = await db
      .select()
      .from(taskReservations)
      .where(eq(taskReservations.deviceId, f.deviceId));
    expect(reservation?.fence).toBe(2n);
  });

  it("does not publish an outbox record owned by a stale reservation fence", async () => {
    const f = await fixture();
    const task = (await f.post()).json();
    const [{ commandId }] = task.attempts;
    await db
      .update(taskReservations)
      .set({ fence: 2n })
      .where(eq(taskReservations.deviceId, f.deviceId));
    const publish = vi.fn<
      (topic: string, payload: string, expiresAt: Date) => Promise<void>
    >(async () => {});
    const outbox = createCommandOutbox(
      database!.client,
      publish,
      undefined,
      () => f.clock.value,
    );
    await outbox.runOnce();
    expect(
      publish.mock.calls.some(
        ([, payload]) => JSON.parse(payload).commandId === commandId,
      ),
    ).toBe(false);
    const [row] = await db
      .select()
      .from(commandOutbox)
      .where(eq(commandOutbox.commandId, commandId));
    expect(row?.attempts).toBe(0);
  });
});
