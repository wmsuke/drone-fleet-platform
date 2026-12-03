import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  canonicalBridgeJson,
  type SimulationEvidenceEvent,
} from "@drone-fleet/protocol";
import type { Database } from "./connection.js";
import {
  bridgeActionEvents,
  bridgeCancelEvents,
  bridgeConfigurations,
  bridgeConflicts,
  bridgeHealthEvents,
  bridgeReports,
  simulationEvidenceEvents as events,
} from "./schema.js";

const slotNs = 100_000_000;

function validWindow(message: SimulationEvidenceEvent) {
  const { batch } = message;
  const end = (batch.fromSequence + batch.expectedSamples) * slotNs;
  return (
    batch.worldInstanceId === message.serverInstanceId &&
    Number.isSafeInteger(end) &&
    batch.fromSequence % batch.expectedSamples === 0 &&
    batch.missingSamples === batch.expectedSamples - batch.samples.length &&
    (batch.contactCoverage !== "CLEAR" ||
      (batch.contactThroughNs !== null && batch.contactThroughNs >= end)) &&
    batch.samples.every((sample, index) => {
      const slot = Math.floor(sample.sourceNs / slotNs);
      const previous = batch.samples[index - 1];
      return (
        sample.sourceSequence === slot &&
        slot >= batch.fromSequence &&
        slot < batch.fromSequence + batch.expectedSamples &&
        (!previous || sample.sourceSequence > previous.sourceSequence) &&
        Date.parse(sample.observedAt) <= Date.parse(message.timestamp) &&
        (batch.contactCoverage !== "CLEAR" || sample.contact === "CLEAR") &&
        (sample.contact !== "CONTACT" || batch.contactCoverage === "CONTACT")
      );
    })
  );
}

export function createSimulationEvidenceRepository(db: Database) {
  return {
    async save(message: SimulationEvidenceEvent, receivedAt: Date) {
      const { batch, eventId, deviceId, configurationId } = message;
      const payloadHash = createHash("sha256")
        .update(canonicalBridgeJson(message))
        .digest("hex");
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`bridge-event:${eventId}`},0))`,
        );
        const receipt = (at: Date) => ({
          schemaVersion: 1 as const,
          deviceId,
          eventId,
          payloadHash,
          status: "STORED" as const,
          timestamp: at.toISOString(),
        });
        const [old] = await tx
          .select()
          .from(events)
          .where(eq(events.eventId, eventId));
        if (old?.payloadHash === payloadHash) return receipt(old.receivedAt);
        let conflict = !!old;
        for (const table of [
          bridgeReports,
          bridgeActionEvents,
          bridgeCancelEvents,
          bridgeHealthEvents,
        ]) {
          if (
            (
              await tx
                .select({ id: table.eventId })
                .from(table)
                .where(eq(table.eventId, eventId))
            ).length
          )
            conflict = true;
        }
        if (conflict) {
          await tx
            .insert(bridgeConflicts)
            .values({ eventId, payloadHash, receivedAt });
          return null;
        }
        const [configuration] = await tx
          .select()
          .from(bridgeConfigurations)
          .where(eq(bridgeConfigurations.configurationId, configurationId));
        const [report] = await tx
          .select({ eventId: bridgeReports.eventId })
          .from(bridgeReports)
          .where(
            and(
              sql`${bridgeReports.message}->>'configurationId' = ${configurationId}`,
              eq(bridgeReports.deviceId, deviceId),
              eq(bridgeReports.disposition, "CURRENT"),
              sql`${bridgeReports.message}->>'journalId' = ${message.journalId}`,
            ),
          )
          .limit(1);
        const snapshot = configuration?.snapshot;
        const namespace = snapshot?.namespace.slice(1);
        if (
          !snapshot ||
          !report ||
          snapshot.deviceId !== deviceId ||
          snapshot.serverInstanceId !== message.serverInstanceId ||
          snapshot.adapterConfigurationId !== message.adapterConfigurationId ||
          snapshot.profile.definition.model !== "gazebo_x3" ||
          batch.poseFrame !== namespace + "/map" ||
          batch.velocityFrame !== namespace + "/base_link" ||
          Date.parse(message.timestamp) > receivedAt.getTime() + 5000 ||
          !validWindow(message)
        )
          return null;
        const [created] = await tx
          .insert(events)
          .values({
            eventId,
            deviceId,
            worldInstanceId: batch.worldInstanceId,
            clockEpoch: batch.clockEpoch,
            fromSequence: batch.fromSequence,
            payloadHash,
            message,
            receivedAt,
          })
          .onConflictDoNothing()
          .returning({ eventId: events.eventId });
        if (!created) {
          const [original] = await tx
            .select({ eventId: events.eventId })
            .from(events)
            .where(
              and(
                eq(events.deviceId, deviceId),
                eq(events.worldInstanceId, batch.worldInstanceId),
                eq(events.clockEpoch, batch.clockEpoch),
                eq(events.fromSequence, batch.fromSequence),
              ),
            );
          await tx
            .insert(bridgeConflicts)
            .values({
              eventId: original?.eventId ?? eventId,
              payloadHash,
              receivedAt,
            });
          return null;
        }
        return receipt(receivedAt);
      });
    },
  };
}
