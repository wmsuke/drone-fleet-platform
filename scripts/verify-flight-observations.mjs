import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
/* global fetch, AbortSignal */
import { setTimeout } from "node:timers/promises";

const base = `http://127.0.0.1:${process.argv[2]}/devices/gazebo-x3`;
const namespace = `fleet/d_${Buffer.from("gazebo-x3").toString("hex")}`;
const runs = await Promise.all(
  [1, 2, 3].map(async (attempt) => {
    const path = join(process.argv[3], `flight-${attempt}`, "result.json");
    return JSON.parse(await readFile(path, "utf8"));
  }),
);
for (const run of runs) {
  assert.equal(run.status, "PASSED");
  assert.equal(run.scenario, "ascent-hover");
  assert.deepEqual(run.childExitCodes, [0, 0]);
  assert.equal(run.clockEpoch, 0); // Epoch local to each new world.
  assert.match(run.worldInstanceId, /^[0-9a-f-]{36}$/);
}
assert.notEqual(runs[0].worldInstanceId, runs[1].worldInstanceId);
assert.equal(runs[0].worldSha256, runs[1].worldSha256);
assert.notEqual(runs[1].worldInstanceId, runs[2].worldInstanceId);
assert.notEqual(runs[1].worldSha256, runs[2].worldSha256);
assert.deepEqual(
  runs.map((run) => run.batteryEnabled),
  [false, false, true],
);
const [minimumBattery, maximumBattery] = runs[2].batteryRange.map(
  (value) => value * 100,
);
assert(maximumBattery > minimumBattery);
const deadline = performance.now() + 15_000;
while (performance.now() < deadline) {
  const response = await fetch(`${base}/observations?limit=1000`, {
    signal: AbortSignal.timeout(2000),
  });
  if (response.ok) {
    const body = await response.json();
    const rows = Array.isArray(body) ? body : body.observations;
    const samples = rows
      .map((row) => row.message.payload)
      .filter(
        ({ position, quality }) =>
          position?.kind === "LOCAL" && quality.position.timeDomain === "ROS",
      );
    const heightsByEpoch = new Map();
    for (const { position, quality } of samples) {
      const epoch = quality.position.clockEpoch;
      const heights = heightsByEpoch.get(epoch) ?? [];
      heights.push(position.pose.z);
      heightsByEpoch.set(epoch, heights);
    }
    const ascents = [...heightsByEpoch.values()].filter(
      (heights) => Math.max(...heights) - Math.min(...heights) > 0.3,
    );
    const batterySamples = samples.filter((sample) => sample.battery !== null);
    if (ascents.length >= 3 && batterySamples.length >= 2) {
      const batteryEpoch = Math.max(...heightsByEpoch.keys());
      assert(
        samples.some(
          (sample) =>
            sample.quality.position.clockEpoch < batteryEpoch &&
            sample.battery === null,
        ),
      );
      for (const sample of batterySamples) {
        assert.equal(sample.quality.battery.reason, "VALID");
        assert.equal(sample.quality.battery.timeDomain, "ROS");
        assert.equal(sample.quality.battery.clockEpoch, batteryEpoch);
        assert(sample.battery >= minimumBattery - 0.001);
        assert(sample.battery <= maximumBattery + 0.001);
      }
      assert(
        Math.max(...batterySamples.map((sample) => sample.battery)) >
          Math.min(...batterySamples.map((sample) => sample.battery)),
      );
      for (const sample of samples) {
        assert.equal(sample.position.frameId, `${namespace}/map`);
        assert.equal(
          sample.position.velocity.frameId,
          `${namespace}/base_link`,
        );
        assert.equal(sample.position.convention, "ENU");
        assert.equal(sample.position.unit, "m");
        assert.equal(sample.position.velocity.linearUnit, "m/s");
        assert.equal(sample.position.velocity.angularUnit, "rad/s");
        assert.equal(sample.temperature, null);
        assert.equal(sample.flightStatus, "UNKNOWN");
      }
      for (const type of ["RETURN_HOME", "REBOOT"]) {
        const refusal = await fetch(`${base}/commands`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type }),
          signal: AbortSignal.timeout(2000),
        });
        assert.equal(refusal.status, 409);
        assert.equal(
          (await refusal.json()).error,
          "ROS_CONFIGURATION_UNAVAILABLE",
        );
      }
      const history = await fetch(`${base}/commands`, {
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(history.status, 200);
      assert.deepEqual(await history.json(), []);
      await new Promise((resolve, reject) => {
        process.stdout.write(
          JSON.stringify(samples, null, 2) + "\n",
          (error) => (error ? reject(error) : resolve()),
        );
      });
      process.exit(0);
    }
  }
  await setTimeout(250);
}
throw new Error(
  "Gazebo ascent or clock epoch change was not observed in stored ROS telemetry",
);
