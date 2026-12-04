import { z } from "zod";
import { messageBaseSchema } from "./common.js";
import { bridgeAiSchema } from "./bridge.js";

const configurationDigest = z.string().regex(/^[0-9a-f]{64}$/);

export const taskModelContextSchema = z
  .object({
    model: bridgeAiSchema,
    modelRefs: z.tuple([]),
  })
  .strict();

export const taskDesiredConfigurationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("LEGACY_UNRECORDED") }).strict(),
  z.object({ status: z.literal("UNSET") }).strict(),
  z
    .object({
      status: z.literal("PINNED"),
      configurationId: configurationDigest,
      revision: z.number().int().positive().safe(),
    })
    .strict(),
]);

export type TaskModelContext = z.infer<typeof taskModelContextSchema>;
export type TaskDesiredConfiguration = z.infer<
  typeof taskDesiredConfigurationSchema
>;

export const taskRequestSchema = z
  .object({
    schemaVersion: z.literal(1),
    type: z.literal("RETURN_HOME"),
    deviceId: messageBaseSchema.shape.deviceId,
  })
  .strict();

export const taskIdSchema = z
  .uuidv4()
  .transform((value) => value.toLowerCase());
export const taskStates = [
  "QUEUED",
  "RUNNING",
  "EVALUATING",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "RECOVERING",
  "WAITING_FOR_HUMAN",
] as const;
export const taskAttemptStates = [
  "PREPARED",
  "DISPATCHING",
  "RUNNING",
  "EVALUATING",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "UNCERTAIN",
  "REJECTED",
] as const;
export const taskOutcomes = [
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "UNCERTAIN",
] as const;

export const returnHomeTaskDefinition = {
  version: 1,
  type: "RETURN_HOME",
  success: {
    homeDistanceMm: 200,
    stoppedSpeedMmPerSecond: 50,
    stoppedYawMilliRadPerSecond: 50,
    holdMs: 1000,
    maxObservationGapMs: 200,
    contactAllowed: false,
  },
  constraints: {
    minBatteryPercent: 20,
    maxDistanceMm: 10000,
    minAltitudeMm: 500,
    maxAltitudeMm: 3000,
    maxSpeedMmPerSecond: 500,
    maxAccelerationMmPerSecondSquared: 1000,
    sensorFreshnessMs: 3000,
    heartbeatTimeoutMs: 3000,
    wallDeadlineMs: 300000,
  },
  evaluatorRef: { id: "flight-return-home", version: "1.0.0" },
  recoveryPolicyRef: { id: "flight-return-home-recovery", version: "1.0.0" },
} as const;

export type TaskRequest = z.infer<typeof taskRequestSchema>;
export type TaskDefinition = typeof returnHomeTaskDefinition & {
  home: { homeId: string; frameId: string; worldInstanceId: string };
};
