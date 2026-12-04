import { createHash } from "node:crypto";
import { and, asc, between, desc, eq, lte, sql } from "drizzle-orm";
import {
  canonicalBridgeJson,
  type BridgeActionEvent,
  type SimulationEvidenceEvent,
} from "@drone-fleet/protocol";
import {
  bridgeActionEvents as events,
  bridgeConflicts as conflicts,
  bridgeReports,
  bridgeConfigurations,
  rosCommandTargets as targets,
  bridgeCommandConfigurations as bindings,
  commands,
  devices,
  bridgeCancelEvents,
  rosCommandCancels,
  bridgeHealthEvents,
  taskAttempts,
  simulationEvidenceEvents,
} from "./schema.js";
import type { Database } from "./connection.js";
import type { Transaction } from "./ros-commands.js";
import { appendAudit } from "./audit.js";
const hash = (v: unknown) =>
  createHash("sha256").update(canonicalBridgeJson(v)).digest("hex");
const hashBytes = (cdr: string) => {
  const bytes = Buffer.from(cdr, "base64");
  return bytes.toString("base64") === cdr
    ? createHash("sha256").update(bytes).digest("hex")
    : null;
};
const terminal = ["SUCCEEDED", "FAILED", "REJECTED", "CANCELLED"];
type SimulationStop = Extract<
  BridgeActionEvent,
  { kind: "STOP_OBSERVATION"; schemaVersion: 2 }
>;

function validHoldWindow(message: SimulationStop) {
  const { samples } = message;
  const first = samples[0];
  const last = samples.at(-1);
  return (
    first?.receivedAt === message.firstSampleAt &&
    last?.receivedAt === message.lastSampleAt &&
    last.sourceNs - first.sourceNs >= message.dwellMs * 1_000_000 &&
    message.speedMmPerSecond ===
      Math.max(...samples.map((sample) => sample.speedMmPerSecond)) &&
    message.yawRateMilliRadPerSecond ===
      Math.max(...samples.map((sample) => sample.yawRateMilliRadPerSecond)) &&
    message.yawRateMilliRadPerSecond <= 50 &&
    samples.every((sample, index) => {
      const previous = samples[index - 1];
      if (!previous) return true;
      const sourceGap = sample.sourceNs - previous.sourceNs;
      const receiveGap =
        Date.parse(sample.receivedAt) - Date.parse(previous.receivedAt);
      return (
        sample.sequence === previous.sequence + 1 &&
        sourceGap > 0 &&
        sourceGap <= 200_000_000 &&
        receiveGap >= 0 &&
        receiveGap <= 200
      );
    })
  );
}

const slotNs = 100_000_000;
const stopLimit = 50;

function matchingMotion(
  sample: SimulationEvidenceEvent["batch"]["samples"][number],
  motion: SimulationStop["samples"][number],
) {
  const { x, y, z } = sample.linearMmPerSecond;
  const axes = [Math.abs(x), Math.abs(y), Math.abs(z)];
  const yaw = Math.abs(sample.angularMilliRadPerSecond.z);
  // Both sources round the norm up; the saved component vector uses nearest integers.
  const minSpeed = Math.ceil(
    Math.hypot(...axes.map((axis) => Math.max(0, axis - 0.5))),
  );
  const maxSpeed = Math.ceil(Math.hypot(...axes.map((axis) => axis + 0.5)));
  return (
    sample.speedMmPerSecond <= stopLimit &&
    sample.yawRateMilliRadPerSecond <= stopLimit &&
    sample.speedMmPerSecond === motion.speedMmPerSecond &&
    sample.yawRateMilliRadPerSecond === motion.yawRateMilliRadPerSecond &&
    sample.speedMmPerSecond >= minSpeed &&
    sample.speedMmPerSecond <= maxSpeed &&
    sample.yawRateMilliRadPerSecond >= yaw &&
    sample.yawRateMilliRadPerSecond <= yaw + 1
  );
}

async function simulationStopCoverage(
  tx: Transaction,
  message: SimulationStop,
) {
  const first = message.samples[0]!.sourceNs;
  const last = message.samples.at(-1)!.sourceNs;
  const firstSlot = Math.floor(first / slotNs);
  const lastSlot = Math.floor(last / slotNs);
  const start = firstSlot - (firstSlot % 10);
  const end = lastSlot - (lastSlot % 10);
  const batches = await tx
    .select({
      message: simulationEvidenceEvents.message,
      conflicted: sql<boolean>`EXISTS (${tx
        .select({ id: conflicts.eventId })
        .from(conflicts)
        .where(eq(conflicts.eventId, simulationEvidenceEvents.eventId))})`,
    })
    .from(simulationEvidenceEvents)
    .where(
      and(
        eq(simulationEvidenceEvents.deviceId, message.deviceId),
        eq(simulationEvidenceEvents.worldInstanceId, message.serverInstanceId),
        between(simulationEvidenceEvents.fromSequence, start, end),
      ),
    );
  const motionByStamp = new Map(
    message.samples.map((sample) => [sample.sourceNs, sample]),
  );
  for (const { message: evidence, conflicted } of batches) {
    const { batch } = evidence;
    if (
      conflicted ||
      evidence.inputOverflow ||
      evidence.configurationId !== message.configurationId ||
      evidence.journalId !== message.journalId ||
      batch.clockEpoch !== message.worldClockEpoch ||
      batch.contactCoverage !== "CLEAR"
    )
      return "CONFLICT";
    const slots = new Map(
      batch.samples.map((sample) => [sample.sourceSequence, sample]),
    );
    for (
      let slot = Math.max(firstSlot, batch.fromSequence);
      slot < Math.min(lastSlot + 1, batch.fromSequence + batch.expectedSamples);
      slot++
    ) {
      const sample = slots.get(slot);
      const wholeSlot = slot * slotNs >= first && (slot + 1) * slotNs <= last;
      // Boundary slots can select an observation outside the STOP span.
      if (!sample || sample.sourceNs < first || sample.sourceNs > last) {
        if (wholeSlot) return "CONFLICT";
        continue;
      }
      const motion = motionByStamp.get(sample.sourceNs);
      const lag = motion
        ? Date.parse(motion.receivedAt) - Date.parse(sample.observedAt)
        : NaN;
      if (
        !motion ||
        !(lag >= 0 && lag <= 200) ||
        sample.contact !== "CLEAR" ||
        sample.goalId !== message.goalId ||
        sample.mode !== "HOLD" ||
        sample.constraint !== null ||
        !matchingMotion(sample, motion)
      )
        return "CONFLICT";
    }
  }
  return batches.length === (end - start) / 10 + 1 ? "APPLIED" : "PENDING";
}

// 実ROS startedAtが得られた時だけ、開始証拠とその時点の構成報告を保存する。
export async function bindExecution(
  tx: Transaction,
  target: typeof targets.$inferSelect,
  message: BridgeActionEvent,
  startedAt: Date,
) {
  const [bound] = await tx
    .select()
    .from(bindings)
    .where(eq(bindings.commandId, target.commandId));
  if (bound)
    return (
      bound.goalId === message.goalId &&
      bound.configurationId === target.configurationId &&
      bound.startedAt.getTime() === startedAt.getTime()
    );

  const [task] = await tx
    .select({ id: taskAttempts.attemptId })
    .from(taskAttempts)
    .where(eq(taskAttempts.commandId, target.commandId));
  let reportEventId = target.reportEventId;
  if (task) {
    const at = startedAt.toISOString();
    const [report] = await tx
      .select({
        id: bridgeReports.eventId,
        disposition: bridgeReports.disposition,
        configurationId: sql<string>`${bridgeReports.message}->>'configurationId'`,
        conflicted: sql<boolean>`EXISTS (
          SELECT 1 FROM ${conflicts} AS conflict
          WHERE conflict.event_id = bridge_reports.event_id
        )`,
      })
      .from(bridgeReports)
      .where(
        and(
          eq(bridgeReports.deviceId, target.deviceId),
          sql`${bridgeReports.disposition} NOT IN ('STALE', 'JOURNAL_MISMATCH')`,
          sql`${bridgeReports.message}->>'journalId' = ${message.journalId}`,
          sql`(${bridgeReports.message}->>'timestamp')::timestamptz <= ${at}::timestamptz`,
          sql`(${bridgeReports.message}->>'timestamp')::timestamptz > ${at}::timestamptz - interval '15 seconds'`,
          sql`${bridgeReports.receivedAt} > ${at}::timestamptz - interval '15 seconds'`,
        ),
      )
      .orderBy(desc(sql`(${bridgeReports.message}->>'reportSequence')::bigint`))
      .limit(1);
    if (
      !report ||
      report.disposition !== "CURRENT" ||
      report.configurationId !== target.configurationId ||
      report.conflicted
    )
      return false;
    reportEventId = report.id;
  }
  const inserted = await tx
    .insert(bindings)
    .values({
      commandId: target.commandId,
      goalId: message.goalId,
      configurationId: target.configurationId,
      reportEventId,
      startedAt,
      startEventId: task ? message.eventId : null,
    })
    .onConflictDoNothing()
    .returning({ commandId: bindings.commandId });
  return inserted.length === 1;
}
export function createBridgeExecutionRepository(db: Database) {
  return {
    async save(message: BridgeActionEvent, receivedAt: Date) {
      const payloadHash = hash(message);
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`bridge-event:${message.eventId}`},0))`,
        );
        if (
          (
            await tx
              .select()
              .from(bridgeHealthEvents)
              .where(eq(bridgeHealthEvents.eventId, message.eventId))
          ).length ||
          (
            await tx
              .select()
              .from(simulationEvidenceEvents)
              .where(eq(simulationEvidenceEvents.eventId, message.eventId))
          ).length
        ) {
          await tx
            .insert(conflicts)
            .values({ eventId: message.eventId, payloadHash, receivedAt });
          return null;
        }
        const [cancelEvent] = await tx
          .select()
          .from(bridgeCancelEvents)
          .where(eq(bridgeCancelEvents.eventId, message.eventId));
        if (cancelEvent) {
          await tx
            .insert(conflicts)
            .values({ eventId: message.eventId, payloadHash, receivedAt });
          await tx
            .update(rosCommandCancels)
            .set({ assessment: "UNCERTAIN" })
            .where(eq(rosCommandCancels.cancelId, cancelEvent.cancelId));
          return null;
        }
        const [old] = await tx
          .select()
          .from(events)
          .where(eq(events.eventId, message.eventId));
        const [configEvent] = await tx
          .select()
          .from(bridgeReports)
          .where(eq(bridgeReports.eventId, message.eventId));
        if (old || configEvent) {
          if (!old || old.payloadHash !== payloadHash) {
            await tx
              .insert(conflicts)
              .values({ eventId: message.eventId, payloadHash, receivedAt });
            if (old) {
              await tx
                .select()
                .from(devices)
                .where(eq(devices.deviceId, old.deviceId))
                .for("update");
              await tx
                .update(targets)
                .set({
                  conflicted: true,
                  stopConfirmed: false,
                  notStarted: false,
                })
                .where(eq(targets.commandId, old.commandId));
            }
            return null;
          }
          return {
            schemaVersion: 1 as const,
            deviceId: message.deviceId,
            eventId: message.eventId,
            payloadHash,
            status: "STORED" as const,
            timestamp: old.receivedAt.toISOString(),
          };
        }
        await tx
          .select()
          .from(devices)
          .where(eq(devices.deviceId, message.deviceId))
          .for("update");
        const [target] = await tx
          .select()
          .from(targets)
          .where(eq(targets.commandId, message.commandId))
          .for("update");
        const [command] = await tx
          .select()
          .from(commands)
          .where(eq(commands.commandId, message.commandId))
          .for("update");
        const [configuration] = target
          ? await tx
              .select()
              .from(bridgeConfigurations)
              .where(
                eq(
                  bridgeConfigurations.configurationId,
                  target.configurationId,
                ),
              )
          : [];
        const [report] = target
          ? await tx
              .select()
              .from(bridgeReports)
              .where(eq(bridgeReports.eventId, target.reportEventId))
          : [];
        let disposition = "APPLIED";
        const timestamp = new Date(message.timestamp);
        const validScope =
          target &&
          command &&
          configuration &&
          report &&
          target.deviceId === message.deviceId &&
          command.deviceId === message.deviceId &&
          configuration.deviceId === message.deviceId &&
          report.deviceId === message.deviceId &&
          target.configurationId === message.configurationId &&
          configuration.snapshot.serverInstanceId ===
            message.serverInstanceId &&
          report.message.journalId === message.journalId &&
          (!target.goalId || target.goalId === message.goalId);
        if (!validScope) disposition = "UNMATCHED";
        else if (
          timestamp.getTime() > receivedAt.getTime() + 5000 ||
          timestamp < command.createdAt
        )
          disposition = "CONFLICT";
        else if (target.conflicted) disposition = "CONFLICT";
        else {
          // 終端保存が先に失敗した場合、STOPは未確認のまま端末から再送させる。
          if (message.kind === "STOP_OBSERVATION" && !target.terminalEventId)
            return null;
          // 保存済み対応は以後差し替えない。未知goalの再送を作る処理は存在しない。
          if (!target.goalId)
            await tx
              .update(targets)
              .set({ goalId: message.goalId })
              .where(eq(targets.commandId, target.commandId));
          let next: string | null = null;
          let startedAt: Date | null = null;
          if (message.kind === "GOAL_ACCEPTED") {
            if (!target.acceptedAt)
              await tx
                .update(targets)
                .set({ acceptedAt: timestamp })
                .where(eq(targets.commandId, target.commandId));
          } else if (message.kind === "GOAL_REJECTED") {
            const evidence = message.adapterDecision;
            if (evidence && hashBytes(evidence.cdr) !== evidence.hash)
              disposition = "CONFLICT";
            next = "REJECTED";
          } else if (message.kind === "FEEDBACK") {
            // feedbackは開始証拠になるが、進捗から成功は作らない。
            next = "RUNNING";
            startedAt = new Date(message.startedAt);
          } else if (message.kind === "EXECUTION") {
            next = message.status;
            startedAt = message.startedAt ? new Date(message.startedAt) : null;
            const evidence = message.result;
            if (
              evidence &&
              (message.schemaVersion === 2
                ? configuration.snapshot.profile.definition.model !==
                    "gazebo_x3" ||
                  message.result.observation.worldInstanceId !==
                    message.serverInstanceId
                : configuration.snapshot.profile.definition.model ===
                  "gazebo_x3")
            )
              disposition = "CONFLICT";
            if (message.rawResult?.cdr) {
              const raw = Buffer.from(message.rawResult.cdr, "base64");
              if (
                raw.toString("base64") !== message.rawResult.cdr ||
                raw.length !== message.rawResult.bytes ||
                createHash("sha256").update(raw).digest("hex") !==
                  message.rawResult.hash
              )
                disposition = "CONFLICT";
            }
            if (terminal.includes(next) && next !== "REJECTED" && !evidence)
              disposition = "CONFLICT";
            if (evidence) {
              const bytes = Buffer.from(evidence.cdr, "base64");
              if (
                bytes.toString("base64") !== evidence.cdr ||
                createHash("sha256").update(bytes).digest("hex") !==
                  evidence.hash ||
                evidence.started !== !!startedAt ||
                evidence.startedAt !== (message.startedAt ?? null) ||
                evidence.finishedAt !== message.timestamp ||
                evidence.homeId !== configuration.snapshot.homeId ||
                evidence.poseFrame !==
                  configuration.snapshot.namespace.slice(1) + "/map" ||
                evidence.velocityFrame !== evidence.poseFrame ||
                (next === "SUCCEEDED" &&
                  (evidence.rosStatus !== 4 ||
                    evidence.homeDistanceMm > 200 ||
                    evidence.speedMmPerSecond > 50 ||
                    evidence.stableDurationMs < 1000 ||
                    message.reason !== "HOME_REACHED")) ||
                (next === "FAILED" && evidence.rosStatus !== 6) ||
                (next === "CANCELLED" && evidence.rosStatus !== 5) ||
                (next === "REJECTED" &&
                  (evidence.started || evidence.rosStatus !== 6))
              )
                disposition = "CONFLICT";
            }
          } else if (message.kind === "STOP_OBSERVATION") {
            const [result] = await tx
              .select()
              .from(events)
              .where(eq(events.eventId, message.terminalEventId));
            const end = Date.parse(message.lastSampleAt),
              begin = Date.parse(message.firstSampleAt);
            const simulatedStop = message.schemaVersion === 2;
            if (
              !target.terminalEventId ||
              target.terminalEventId !== message.terminalEventId ||
              !result ||
              result.disposition !== "APPLIED" ||
              !["SUCCEEDED", "FAILED", "CANCELLED"].includes(
                command.executionStatus,
              ) ||
              message.flightStatus !==
                (configuration.snapshot.profile.definition.model === "gazebo_x3"
                  ? "HOLD"
                  : "IDLE") ||
              (message.flightStatus === "HOLD" && !validHoldWindow(message)) ||
              (message.schemaVersion === 2 &&
                (result.message.kind !== "EXECUTION" ||
                  result.message.schemaVersion !== 2 ||
                  result.message.result.observation.sourceNs >=
                    message.samples[0]!.sourceNs)) ||
              message.speedMmPerSecond > 50 ||
              message.dwellMs < 1000 ||
              end - begin < 1000 ||
              end <= begin ||
              begin < Date.parse(result.message.timestamp) ||
              message.dwellMs > end - begin ||
              end > timestamp.getTime() ||
              timestamp.getTime() - end >= 3000 ||
              timestamp.getTime() - Date.parse(result.message.timestamp) >
                (simulatedStop ? 15_000 : 5000) ||
              (simulatedStop && timestamp > target.resultDeadline) ||
              message.poseFrame !==
                configuration.snapshot.namespace.slice(1) + "/map"
            )
              disposition = "CONFLICT";
            else if (message.schemaVersion === 2) {
              const coverage = await simulationStopCoverage(tx, message);
              if (coverage === "PENDING") return null; // Retry when the missing batch arrives.
              disposition = coverage;
            }
            if (disposition === "APPLIED") {
              await tx
                .update(targets)
                .set({ stopConfirmed: true })
                .where(eq(targets.commandId, target.commandId));
              await tx
                .update(bindings)
                .set({ stopConfirmed: true })
                .where(eq(bindings.commandId, target.commandId));
            }
          }
          if (next && disposition === "APPLIED") {
            if (
              next === "REJECTED" &&
              (startedAt ||
                command.executionStartedAt ||
                (message.kind === "EXECUTION" &&
                  !message.result &&
                  message.reason !== "REJECTED_EXPIRED"))
            )
              disposition = "CONFLICT";
            else if (
              startedAt &&
              (startedAt < command.createdAt ||
                !command.expiresAt ||
                startedAt >= command.expiresAt ||
                timestamp < startedAt ||
                (command.executionStartedAt &&
                  command.executionStartedAt.getTime() !== startedAt.getTime()))
            )
              disposition = "CONFLICT";
            else if (
              ["RUNNING", "SUCCEEDED", "FAILED", "CANCELLED"].includes(next) &&
              !startedAt
            )
              disposition = "CONFLICT";
            else if (terminal.includes(command.executionStatus)) {
              disposition =
                next === command.executionStatus ||
                next === "RUNNING" ||
                next === "UNCERTAIN"
                  ? "STALE"
                  : "CONFLICT";
              if (
                next === command.executionStatus &&
                message.kind === "EXECUTION" &&
                message.result &&
                target.terminalEventId
              ) {
                const [canonical] = await tx
                  .select()
                  .from(events)
                  .where(eq(events.eventId, target.terminalEventId));
                if (
                  canonical?.message.kind === "EXECUTION" &&
                  canonical.message.result &&
                  canonical.message.result.hash !== message.result.hash
                )
                  disposition = "CONFLICT";
              }
            } else if (
              command.executionStatus === "UNCERTAIN" ||
              receivedAt >= target.resultDeadline ||
              timestamp >= target.resultDeadline
            )
              disposition = "LATE";
            else if (
              startedAt &&
              !(await bindExecution(tx, target, message, startedAt))
            )
              disposition = "CONFLICT";
            if (disposition === "APPLIED") {
              const finished = next !== "RUNNING";
              await tx
                .update(commands)
                .set({
                  executionStatus: next,
                  ...(startedAt
                    ? {
                        executionStartedAt: startedAt,
                        executionStartedReceivedAt:
                          command.executionStartedReceivedAt ?? receivedAt,
                      }
                    : {}),
                  ...(finished
                    ? {
                        executionResultAt: timestamp,
                        executionResultReceivedAt: receivedAt,
                      }
                    : {}),
                })
                .where(eq(commands.commandId, command.commandId));
              if (terminal.includes(next))
                await tx
                  .update(targets)
                  .set({
                    terminalEventId: message.eventId,
                    ...(message.kind === "GOAL_REJECTED" || next === "REJECTED"
                      ? { notStarted: true }
                      : {}),
                  })
                  .where(eq(targets.commandId, target.commandId));
              await appendAudit(tx, {
                action: "command.execution_changed",
                targetKind: "command",
                targetId: command.commandId,
                commandId: command.commandId,
                system: "telemetry-ingestor",
                metadata: {
                  beforeStatus: command.executionStatus,
                  afterStatus: next,
                },
              });
            }
          }
          if (disposition === "CONFLICT") {
            await tx
              .update(targets)
              .set({
                conflicted: true,
                stopConfirmed: false,
                notStarted: false,
              })
              .where(eq(targets.commandId, target.commandId));
            await appendAudit(tx, {
              action: "command.conflict",
              targetKind: "command",
              targetId: target.commandId,
              commandId: target.commandId,
              system: "telemetry-ingestor",
              result: "REJECTED",
              metadata: {
                reason: "RESULT_CONFLICT",
                beforeStatus: command.executionStatus,
                afterStatus:
                  message.kind === "EXECUTION" ? message.status : message.kind,
              },
            });
          }
        }
        await tx.insert(events).values({
          eventId: message.eventId,
          deviceId: message.deviceId,
          commandId: message.commandId,
          payloadHash,
          message,
          disposition,
          receivedAt,
        });
        return {
          schemaVersion: 1 as const,
          deviceId: message.deviceId,
          eventId: message.eventId,
          payloadHash,
          status: "STORED" as const,
          timestamp: receivedAt.toISOString(),
        };
      });
    },
    async expire(now: Date) {
      const open = await db
        .select()
        .from(targets)
        .where(
          and(
            eq(targets.stopConfirmed, false),
            eq(targets.notStarted, false),
            lte(targets.resultDeadline, now),
          ),
        )
        .orderBy(asc(targets.deviceId));
      for (const target of open)
        await db.transaction(async (tx) => {
          await tx
            .select()
            .from(devices)
            .where(eq(devices.deviceId, target.deviceId))
            .for("update");
          const [command] = await tx
            .select()
            .from(commands)
            .where(eq(commands.commandId, target.commandId))
            .for("update");
          if (
            !command ||
            terminal.includes(command.executionStatus) ||
            command.executionStatus === "UNCERTAIN"
          )
            return;
          await tx
            .update(commands)
            .set({
              executionStatus: "UNCERTAIN",
              executionResultAt: now,
              executionResultReceivedAt: now,
            })
            .where(eq(commands.commandId, target.commandId));
          await appendAudit(tx, {
            action: "command.execution_changed",
            targetKind: "command",
            targetId: target.commandId,
            commandId: target.commandId,
            system: "telemetry-ingestor",
            metadata: {
              beforeStatus: command.executionStatus,
              afterStatus: "UNCERTAIN",
            },
          });
        });
    },
    async get(commandId: string) {
      const [state] = await db
        .select({
          target: targets,
          command: commands,
          configuration: bridgeConfigurations.snapshot,
        })
        .from(targets)
        .innerJoin(commands, eq(commands.commandId, targets.commandId))
        .innerJoin(
          bridgeConfigurations,
          eq(bridgeConfigurations.configurationId, targets.configurationId),
        )
        .where(eq(targets.commandId, commandId));
      if (!state) return null;
      const evidence = await db
        .select()
        .from(events)
        .where(eq(events.commandId, commandId))
        .orderBy(asc(events.receivedAt), asc(events.eventId));
      const last = evidence
        .filter(
          (e) => e.disposition === "APPLIED" && e.message.kind === "EXECUTION",
        )
        .at(-1);
      const handoff =
        state.command.executionStatus === "UNCERTAIN" ||
        (["SUCCEEDED", "FAILED", "CANCELLED"].includes(
          state.command.executionStatus,
        ) &&
          !state.target.stopConfirmed &&
          !!state.command.executionResultAt &&
          Date.now() - state.command.executionResultAt.getTime() >= 5000) ||
        state.target.conflicted;
      return {
        ...state,
        recovery: {
          humanReviewRequired: handoff,
          automaticResubmit: false,
          evidenceEventId: last?.eventId ?? null,
          reason: state.target.conflicted
            ? "EVENT_CONFLICT"
            : state.command.executionStatus === "UNCERTAIN"
              ? last?.message.kind === "EXECUTION" &&
                last.message.status === "UNCERTAIN"
                ? last.message.reason
                : "RESULT_DEADLINE"
              : handoff
                ? "STOP_UNCONFIRMED"
                : null,
          nextAction: handoff ? "RECONCILE_EVIDENCE_AND_INSPECT_DEVICE" : null,
          completedAt: null,
          durationMs: null,
          cost: null,
        },
        events: evidence,
      };
    },
  };
}
