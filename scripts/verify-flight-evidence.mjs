import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import process from "node:process";

const [actionsPath, evidencePath] = process.argv.slice(2);
const actions = JSON.parse(readFileSync(actionsPath, "utf8"));
const evidence = readFileSync(evidencePath, "utf8")
  .trim()
  .split("\n")
  .map(JSON.parse);
assert(evidence.length > 2);
for (const { message, receivedAt, payloadHash } of evidence) {
  const { batch } = message;
  assert.equal(message.kind, "SIMULATION_EVIDENCE");
  assert.equal(message.schemaVersion, 2);
  assert.equal(message.serverInstanceId, batch.worldInstanceId);
  assert(/^[a-f0-9]{64}$/.test(payloadHash));
  assert(Date.parse(receivedAt) >= Date.parse(message.timestamp) - 5000);
  assert.equal(batch.samples.length + batch.missingSamples, 10);
  if (batch.contactCoverage === "CLEAR")
    assert(batch.contactThroughNs >= (batch.fromSequence + 10) * 100_000_000);
}
for (const run of [actions.cancelled, actions.returned]) {
  const result = run.events.find(
    ({ message }) =>
      message.kind === "EXECUTION" &&
      message.status === run.command.executionStatus,
  )?.message;
  const stop = run.events.find(
    ({ message }) => message.kind === "STOP_OBSERVATION",
  )?.message;
  assert.equal(result?.schemaVersion, 2);
  assert.equal(result.result.observation.timeDomain, "ROS");
  assert.equal(
    result.result.observation.worldInstanceId,
    stop.serverInstanceId,
  );
  assert(result.result.observation.sourceNs <= stop.samples[0].sourceNs);
  const scoped = evidence.filter(
    ({ message }) =>
      message.serverInstanceId === result.serverInstanceId &&
      message.configurationId === result.configurationId,
  );
  const samples = scoped.flatMap(({ message }) => message.batch.samples);
  assert(samples.some(({ observedAt }) => observedAt < result.startedAt));
  const goal = samples.filter(({ goalId }) => goalId === result.goalId);
  assert(goal.some(({ mode }) => mode === "RETURNING_HOME"));
  assert(
    goal.some(
      ({ mode, sourceNs }) =>
        mode === "HOLD" && sourceNs >= result.result.observation.sourceNs,
    ),
  );
}
