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
const slotNs = 100_000_000;
for (const { message, receivedAt, payloadHash } of evidence) {
  const { batch } = message;
  assert.equal(message.kind, "SIMULATION_EVIDENCE");
  assert.equal(message.schemaVersion, 2);
  assert.equal(message.serverInstanceId, batch.worldInstanceId);
  assert(/^[a-f0-9]{64}$/.test(payloadHash));
  assert(Date.parse(receivedAt) >= Date.parse(message.timestamp) - 5000);
  assert.equal(batch.samples.length + batch.missingSamples, 10);
  assert.equal(batch.expectedSamples, 10);
  assert.equal(batch.fromSequence % batch.expectedSamples, 0);
  for (const [index, sample] of batch.samples.entries()) {
    assert.equal(Math.floor(sample.sourceNs / slotNs), sample.sourceSequence);
    assert(sample.sourceSequence >= batch.fromSequence);
    assert(sample.sourceSequence < batch.fromSequence + batch.expectedSamples);
    assert(sample.observedAt <= message.timestamp);
    if (index)
      assert(sample.sourceSequence > batch.samples[index - 1].sourceSequence);
  }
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
      message.configurationId === result.configurationId &&
      message.journalId === result.journalId &&
      message.batch.clockEpoch === stop.worldClockEpoch,
  );
  const samples = scoped.flatMap(({ message }) => message.batch.samples);
  const beforeStart = samples.findLast(
    ({ observedAt }) => observedAt < result.startedAt,
  );
  assert(beforeStart, "no evidence before start");
  const firstSlot = beforeStart.sourceSequence;
  const lastSlot = Math.floor(stop.samples.at(-1).sourceNs / slotNs);
  const covering = evidence.filter(
    ({ message: { batch } }) =>
      batch.worldInstanceId === result.serverInstanceId &&
      batch.fromSequence <= lastSlot &&
      batch.fromSequence + batch.expectedSamples > firstSlot,
  );
  assert(
    covering.every(
      ({ message }) =>
        !message.inputOverflow &&
        message.configurationId === result.configurationId &&
        message.journalId === result.journalId &&
        message.batch.clockEpoch === stop.worldClockEpoch &&
        message.batch.contactCoverage === "CLEAR",
    ),
  );
  const range = covering
    .flatMap(({ message }) => message.batch.samples)
    .filter(
      ({ sourceSequence }) =>
        sourceSequence >= firstSlot && sourceSequence <= lastSlot,
    );
  assert.equal(
    range.length,
    lastSlot - firstSlot + 1,
    "incomplete flight evidence",
  );
  for (const [index, sample] of range.entries()) {
    assert.equal(sample.sourceSequence, firstSlot + index);
    assert.equal(sample.contact, "CLEAR");
    if (index) {
      assert(sample.observedAt >= range[index - 1].observedAt);
      assert.equal(sample.goalId, result.goalId);
    }
  }
  const goal = samples.filter(({ goalId }) => goalId === result.goalId);
  assert(goal.some(({ mode }) => mode === "RETURNING_HOME"));
  assert(
    goal.some(
      ({ mode, sourceNs }) =>
        mode === "HOLD" && sourceNs >= result.result.observation.sourceNs,
    ),
  );
}
