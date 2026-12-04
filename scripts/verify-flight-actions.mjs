import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setTimeout } from "node:timers/promises";
import { isRosReadinessRejection } from "./ros-e2e-acceptance.mjs";
/* global fetch, AbortSignal */

const origin = `http://127.0.0.1:${process.argv[2]}`;
const device = "/devices/gazebo-x3";
async function request(path, body, headers = {}) {
  const response = await fetch(origin + path, {
    signal: AbortSignal.timeout(3000),
    ...(body && {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function until(label, predicate, timeout = 45_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await setTimeout(150);
  }
  throw Error(label + " timeout");
}

const ready = () =>
  until(
    "Gazebo capability and fresh observations",
    async () => {
      const r = await request(device + "/bridge-configuration");
      return r.status === 200 && r.body.ready && r.body.fresh && r.body;
    },
    65_000,
  );

if (process.argv[3] === "--reset") {
  const before = process.argv[4];
  const after = await until("Gazebo world generation rotation", async () => {
    const response = await request(device + "/bridge-configuration");
    const generation = response.body.reported?.configuration.serverInstanceId;
    return (
      response.status === 200 &&
      generation &&
      generation !== before &&
      response.body
    );
  });
  assert.equal(after.ready, false);
  const refused = await request(device + "/commands", { type: "RETURN_HOME" });
  assert.equal(refused.status, 409);
  process.stdout.write(JSON.stringify({ before, after, refused }) + "\n");
  process.exit(0);
}

const configuration = await ready();
process.stderr.write(JSON.stringify({ configuration }) + "\n");
assert.deepEqual(configuration.supportedOperations, ["RETURN_HOME"]);
const refusal = await request(device + "/commands", { type: "REBOOT" });
assert.equal(refusal.status, 409, JSON.stringify(refusal));
assert.equal(refusal.body.error, "ROS_CAPABILITY_UNSUPPORTED");

async function start() {
  let response;
  for (let attempt = 0; attempt < 3; attempt++) {
    await ready();
    response = await request(device + "/commands", { type: "RETURN_HOME" });
    if (
      response.status !== 409 ||
      response.body.error !== "ROS_HEALTH_UNAVAILABLE"
    )
      break;
  }
  assert.equal(response.status, 202, JSON.stringify(response));
  return response.body.commandId;
}
async function execution(id) {
  const response = await request(`/commands/${id}/bridge-execution`);
  assert.equal(response.status, 200, JSON.stringify(response));
  return response.body;
}
async function stopped(id, state) {
  let result;
  try {
    return await until(
      state + " and HOLD observed",
      async () => {
        result = await execution(id);
        if (result.target.conflicted)
          throw Error("Conflicting Action evidence");
        if (
          ["UNCERTAIN", "FAILED", "REJECTED"].includes(
            result.command.executionStatus,
          )
        ) {
          throw Error(JSON.stringify(result));
        }
        return (
          result.command.executionStatus === state &&
          result.target.stopConfirmed &&
          result
        );
      },
      65_000,
    );
  } catch (error) {
    process.stderr.write(JSON.stringify({ lastExecution: result }) + "\n");
    throw error;
  }
}

async function verifyTask() {
  const taskKey = randomUUID();
  const taskRequest = {
    schemaVersion: 1,
    type: "RETURN_HOME",
    deviceId: "gazebo-x3",
  };
  const acceptTask = () =>
    request("/tasks", taskRequest, { "Idempotency-Key": taskKey });
  let acceptedTask;
  for (let attempt = 0; attempt < 3; attempt++) {
    await ready();
    acceptedTask = await acceptTask();
    if (!isRosReadinessRejection(acceptedTask)) break;
    await setTimeout(1000);
  }
  assert.equal(acceptedTask.status, 202, JSON.stringify(acceptedTask));
  const { taskId, attempts, status, outcome } = acceptedTask.body;
  assert.equal(status, "QUEUED");
  assert.equal(outcome, null);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, "PREPARED");
  const replay = await acceptTask();
  assert.equal(replay.status, 202);
  assert.equal(replay.body.taskId, taskId);
  assert.equal(replay.body.attempts[0].attemptId, attempts[0].attemptId);
  const blocked = await request(`${device}/commands`, { type: "RETURN_HOME" });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, "DEVICE_RESERVED_FOR_TASK");
  const task = await until("Task awaiting evaluation", async () => {
    const response = await request(`/tasks/${taskId}`);
    assert.notEqual(
      response.body.status,
      "WAITING_FOR_HUMAN",
      JSON.stringify(response),
    );
    return (
      response.status === 200 &&
      response.body.status === "EVALUATING" &&
      response.body
    );
  });
  assert.equal(task.outcome, null);
  assert.equal(task.attempts.length, 1);
  const taskExecution = await execution(attempts[0].commandId);
  assert.equal(
    taskExecution.command.executionStatus,
    "SUCCEEDED",
    JSON.stringify(
      taskExecution.events.map(({ disposition, message }) => ({
        disposition,
        kind: message.kind,
        reason: message.reason,
      })),
    ),
  );
  assert.equal(task.attempts[0].goalId, taskExecution.target.goalId);
  const context = task.attempts[0].executionContext;
  assert.equal(
    task.attempts[0].executionContextId,
    attempts[0].executionContextId,
  );
  assert.equal(context.applied.goalId, taskExecution.target.goalId);
  assert.equal(
    context.applied.configurationId,
    context.expected.configurationId,
  );
  const startEvidence = taskExecution.events.find(
    (event) => event.eventId === context.applied.startEventId,
  );
  assert.equal(startEvidence?.disposition, "APPLIED");
  assert.equal(startEvidence.payloadHash, context.applied.startEventHash);
  assert.equal(startEvidence.message.startedAt, context.applied.startedAt);
  assert.equal(
    context.configuration.serverInstanceId,
    task.attempts[0].serverInstanceId,
  );
  assert.equal(context.configuration.simulation.scenario, "return-home");
  assert.equal(context.configuration.simulation.physicsStepUs, 1000);
  assert.equal(context.configuration.simulation.seed, 42);
  assert.deepEqual(context.model, {
    status: "NOT_APPLICABLE",
    reason: "NOT_USED",
  });
  assert.deepEqual(context.modelRefs, []);
  return task;
}

if (process.argv[3] === "--task") {
  process.stdout.write(JSON.stringify(await verifyTask(), null, 2) + "\n");
  process.exit(0);
}

const cancelledId = await start();
await until(
  "first goal running",
  async () =>
    (await execution(cancelledId)).command.executionStatus === "RUNNING",
);
const cancel = await request(
  `${device}/commands/${cancelledId}/cancel`,
  { reason: "OPERATOR_REQUEST" },
  { "Idempotency-Key": randomUUID() },
);
assert.equal(cancel.status, 202, JSON.stringify(cancel));
const cancelled = await stopped(cancelledId, "CANCELLED");
const returnedId = await start();
const returned = await stopped(returnedId, "SUCCEEDED");
assert.notEqual(cancelled.target.goalId, returned.target.goalId);
for (const result of [cancelled, returned]) {
  const stop = result.events.find(
    (entry) => entry.message.kind === "STOP_OBSERVATION",
  );
  assert.equal(stop?.disposition, "APPLIED");
  assert.equal(stop.message.schemaVersion, 2);
  assert.equal(stop.message.flightStatus, "HOLD");
  assert(stop.message.yawRateMilliRadPerSecond <= 50);
  assert.equal(stop.message.goalId, result.target.goalId);
  const { samples } = stop.message;
  assert(samples.at(-1).sourceNs - samples[0].sourceNs >= 1e9);
  for (const [index, sample] of samples.entries()) {
    assert(sample.speedMmPerSecond <= 50);
    assert(sample.yawRateMilliRadPerSecond <= 50);
    if (index > 0) {
      assert.equal(sample.sequence, samples[index - 1].sequence + 1);
      assert(sample.sourceNs - samples[index - 1].sourceNs <= 200_000_000);
    }
  }
}
const history = await request(device + "/observations?limit=100");
assert.equal(history.status, 200);
const seconds = ({ sec, nanosec }) => sec + nanosec / 1e9;
assert(
  history.body.some(({ message }) => {
    const { flightStatus, position } = message.payload.quality;
    return (
      message.payload.flightStatus === "HOLD" &&
      flightStatus.timeDomain === "ROS" &&
      position.timeDomain === "ROS" &&
      flightStatus.clockEpoch === position.clockEpoch &&
      position.stamp &&
      Math.abs(seconds(flightStatus.stamp) - seconds(position.stamp)) <= 1 &&
      message.payload.diagnostics.some(
        (diagnostic) => diagnostic.name === "gazebo_x3",
      )
    );
  }),
);
process.stdout.write(
  JSON.stringify({ cancelled, returned, refusal }, null, 2) + "\n",
);
