import { z } from "zod";
import { messageBaseSchema } from "./common.js";

const id = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const uuid = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
const counter = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const unknown = z
  .object({
    status: z.literal("UNKNOWN"),
    reason: z.enum(["VERSION_UNREPORTED", "IDENTITY_UNAVAILABLE"]),
  })
  .strict();
const unused = z
  .object({
    status: z.literal("NOT_APPLICABLE"),
    reason: z.literal("NOT_USED"),
  })
  .strict();
export const bridgeAiSchema = z.discriminatedUnion("status", [unused, unknown]);
const component = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("KNOWN"),
      id,
      version: z.enum(["0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.6.0"]),
      releaseDigest: digest,
    })
    .strict(),
  unknown,
]);
const limits = z
  .object({
    minBatteryPercent: z.literal(20),
    maxDistanceMm: z.literal(10000),
    sensorFreshnessMs: z.literal(3000),
    heartbeatTimeoutMs: z.literal(3000),
    positionToleranceMm: z.literal(200),
    stoppedSpeedMmPerSecond: z.literal(50),
    dwellMs: z.literal(1000),
  })
  .strict();
const capabilityProfileBaseSchema = z
  .object({
    profileId: id,
    version: z.literal("1.0.0"),
    model: z.literal("reference_vehicle"),
    operations: z
      .array(
        z
          .object({
            command: z.literal("RETURN_HOME"),
            actionType: z.literal("fleet_bridge_interfaces/action/ReturnHome"),
            actionName: z.literal("return_home"),
          })
          .strict(),
      )
      .min(1)
      .max(1),
    frames: z
      .object({
        position: z.literal("map"),
        velocity: z.literal("base_link"),
        convention: z.literal("ENU"),
        positionUnit: z.literal("m"),
        velocityUnit: z.literal("m/s"),
        angularUnit: z.literal("rad/s"),
      })
      .strict(),
    requiredSensors: z.tuple([
      z.literal("battery"),
      z.literal("odometry"),
      z.literal("runtime_state"),
    ]),
    homeDefinition: z.literal("SERVER_BOOT_REGISTERED_POSE"),
    limits,
  })
  .strict();
export const capabilityProfileSchema = z.discriminatedUnion("version", [
  capabilityProfileBaseSchema,
  capabilityProfileBaseSchema
    .extend({
      version: z.literal("1.1.0"),
      resultCacheMs: z.number().int().min(100).max(900000),
    })
    .strict(),
  capabilityProfileBaseSchema
    .extend({
      version: z.literal("1.2.0"),
      model: z.literal("gazebo_x3"),
      mode: z.literal("SIM_VELOCITY_CONTROL"),
      homeDefinition: z.literal("SIM_HOVER_REGISTERED_POSE"),
      resultCacheMs: z.literal(900000),
    })
    .strict(),
]);
const policy = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("KNOWN"),
      id,
      version: z.literal("1.0.0"),
      digest,
      definition: limits,
    })
    .strict(),
  unknown,
  unused,
]);
const simulationRuntimeSchema = z
  .object({
    packages: digest,
    world: digest,
    adapter: digest,
    controller: digest,
    contact: digest,
    evidence: digest,
    observations: digest,
    modelArchive: digest,
    physicsStepUs: z.literal(1000),
    seed: z.literal(42),
    scenario: z.literal("return-home"),
    clockEpoch: z.literal(0),
  })
  .strict();
export const adapterConfigurationSchema = z
  .object({
    deviceId: messageBaseSchema.shape.deviceId,
    namespace: z.string().regex(/^\/fleet\/d_[0-9a-f]{2,128}$/),
    serverInstanceId: uuid,
    adapterConfigurationId: digest,
    homeId: id,
    profile: z.object({ digest, definition: capabilityProfileSchema }).strict(),
    adapter: z.discriminatedUnion("status", [
      component.options[0].extend({
        version: z.enum(["0.2.0", "0.3.0", "0.4.0", "0.5.0", "1.0.0", "1.1.0"]),
      }),
      unknown,
    ]),
    runtime: z.discriminatedUnion("status", [
      z
        .object({
          status: z.literal("KNOWN"),
          manifestDigest: digest,
          rosDistro: z.literal("jazzy"),
          rmw: z.literal("rmw_fastrtps_cpp"),
          python: z.string().regex(/^3\.12\.\d+$/),
          architecture: z.enum(["arm64", "amd64"]),
        })
        .strict(),
      unknown,
    ]),
    operatingPolicy: policy,
    safetyConfig: policy,
    ai: bridgeAiSchema,
    simulation: simulationRuntimeSchema.optional(),
  })
  .strict();
export const bridgeConfigurationSchema = adapterConfigurationSchema
  .extend({ bridge: component })
  .strict();
const bridgeConfigurationEventBase = z
  .object({
    ...messageBaseSchema.shape,
    kind: z.literal("CONFIGURATION"),
    eventId: uuid,
    sessionId: uuid,
    journalId: uuid,
    sequence: counter,
    configurationId: digest,
    configurationRevision: counter,
    reportSequence: counter,
    configuration: bridgeConfigurationSchema,
  })
  .strict();
export const bridgeConfigurationEventSchema = z.discriminatedUnion(
  "schemaVersion",
  [
    bridgeConfigurationEventBase.extend({
      configuration: bridgeConfigurationSchema.extend({
        ai: unused,
        simulation: z.never().optional(),
        profile: bridgeConfigurationSchema.shape.profile.extend({
          definition: z.union(capabilityProfileSchema.options.slice(0, 2)),
        }),
      }),
    }),
    bridgeConfigurationEventBase.extend({
      schemaVersion: z.literal(2),
      configuration: bridgeConfigurationSchema.extend({
        profile: bridgeConfigurationSchema.shape.profile.extend({
          definition: capabilityProfileSchema.options[2],
        }),
      }),
    }),
  ],
);
const eventBase = z.object({
  ...messageBaseSchema.shape,
  eventId: uuid,
  sessionId: uuid,
  journalId: uuid,
  sequence: counter,
  configurationId: digest,
  commandId: uuid,
  goalId: uuid,
  serverInstanceId: uuid,
});
const metric = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const vector = z
  .object({
    x: z.number().int().safe(),
    y: z.number().int().safe(),
    z: z.number().int().safe(),
  })
  .strict();
export const bridgeReasonSchema = z.enum([
  "GOAL_ACCEPTED",
  "ACTION_REJECTED",
  "EXECUTION_STARTED",
  "FEEDBACK",
  "HOME_REACHED",
  "INJECTED_FAILURE",
  "BRIDGE_WATCHDOG",
  "SENSOR_STALE",
  "LOW_BATTERY",
  "POLICY_REJECTED",
  "REJECTED_EXPIRED",
  "CANCELLED",
  "SERVER_SHUTDOWN",
  "GOAL_ID_MISMATCH",
  "INVALID_GOAL",
  "RESULT_INVALID",
  "RESULT_UNKNOWN",
  "SERVER_CHANGED",
  "RESULT_TIMEOUT",
  "RESULT_CACHE_UNAVAILABLE",
  "RESULT_DEADLINE",
  "BRIDGE_RESTART",
  "CONFIGURATION_MISMATCH",
  "DEVICE_BUSY",
  "STOP_OBSERVED",
]);
export const adapterRejectionReasonSchema = z.enum([
  "INVALID_GOAL",
  "OWNER_MISMATCH",
  "DEVICE_BUSY",
  "COMMAND_REPLAY_OR_FULL",
  "CONFIGURATION_MISMATCH",
  "REJECTED_EXPIRED",
  "INVALID_DEADLINE",
  "INJECTED_REJECT",
  "BRIDGE_WATCHDOG",
  "SENSOR_STALE",
  "LOW_BATTERY",
  "POLICY_REJECTED",
]);
export const bridgeResultEvidenceSchema = z
  .object({
    cdr: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/)
      .max(8192),
    hash: digest,
    rosStatus: z.union([z.literal(4), z.literal(5), z.literal(6)]),
    started: z.boolean(),
    startedAt: messageBaseSchema.shape.timestamp.nullable(),
    finishedAt: messageBaseSchema.shape.timestamp,
    poseFrame: z.string().max(192),
    velocityFrame: z.string().max(192),
    homeId: id,
    poseMm: vector,
    velocityMmPerSecond: vector,
    homeDistanceMm: metric,
    speedMmPerSecond: metric,
    stableDurationMs: metric,
  })
  .strict();
const simulationResult = bridgeResultEvidenceSchema
  .extend({
    observation: z
      .object({
        timeDomain: z.literal("ROS"),
        sourceNs: counter,
        worldInstanceId: uuid,
      })
      .strict(),
  })
  .strict();
const executionBase = eventBase.extend({
  kind: z.literal("EXECUTION"),
  reason: bridgeReasonSchema,
  startedAt: messageBaseSchema.shape.timestamp.optional(),
  result: bridgeResultEvidenceSchema.optional(),
  rawResult: z
    .object({
      hash: digest,
      bytes: metric,
      cdr: z
        .string()
        .regex(/^[A-Za-z0-9+/]+={0,2}$/)
        .max(8192)
        .optional(),
    })
    .strict()
    .optional(),
});
export const bridgeActionEventSchema = z.union([
  eventBase
    .extend({
      kind: z.literal("GOAL_ACCEPTED"),
      reason: z.literal("GOAL_ACCEPTED"),
    })
    .strict(),
  eventBase
    .extend({
      kind: z.literal("GOAL_REJECTED"),
      reason: z.literal("ACTION_REJECTED"),
      adapterDecision: z
        .object({
          reason: adapterRejectionReasonSchema,
          cdr: z
            .string()
            .regex(/^[A-Za-z0-9+/]+={0,2}$/)
            .max(8192),
          hash: digest,
        })
        .strict()
        .optional(),
    })
    .strict(),
  eventBase
    .extend({
      kind: z.literal("FEEDBACK"),
      reason: z.literal("FEEDBACK"),
      startedAt: messageBaseSchema.shape.timestamp,
      distanceMm: metric,
    })
    .strict(),
  executionBase
    .extend({
      status: z.literal("RUNNING"),
      startedAt: messageBaseSchema.shape.timestamp,
    })
    .strict(),
  ...(["SUCCEEDED", "FAILED", "CANCELLED"] as const).map((status) =>
    executionBase
      .extend({
        status: z.literal(status),
        startedAt: messageBaseSchema.shape.timestamp,
        result: bridgeResultEvidenceSchema,
      })
      .strict(),
  ),
  ...(["SUCCEEDED", "FAILED", "CANCELLED", "REJECTED"] as const).map((status) =>
    executionBase
      .extend({
        schemaVersion: z.literal(2),
        status: z.literal(status),
        startedAt:
          status === "REJECTED"
            ? z.never().optional()
            : messageBaseSchema.shape.timestamp,
        result: simulationResult,
      })
      .strict(),
  ),
  executionBase.extend({ status: z.literal("UNCERTAIN") }).strict(),
  executionBase
    .extend({ status: z.literal("REJECTED"), startedAt: z.never().optional() })
    .strict(),
  eventBase
    .extend({
      kind: z.literal("STOP_OBSERVATION"),
      reason: z.literal("STOP_OBSERVED"),
      terminalEventId: uuid,
      flightStatus: z.literal("IDLE"),
      speedMmPerSecond: metric,
      dwellMs: metric,
      poseFrame: z.string().max(192),
      firstSampleAt: messageBaseSchema.shape.timestamp,
      lastSampleAt: messageBaseSchema.shape.timestamp,
    })
    .strict(),
  eventBase
    .extend({
      schemaVersion: z.literal(2),
      kind: z.literal("STOP_OBSERVATION"),
      reason: z.literal("STOP_OBSERVED"),
      terminalEventId: uuid,
      flightStatus: z.literal("HOLD"),
      speedMmPerSecond: metric,
      yawRateMilliRadPerSecond: metric,
      dwellMs: metric,
      poseFrame: z.string().max(192),
      firstSampleAt: messageBaseSchema.shape.timestamp,
      lastSampleAt: messageBaseSchema.shape.timestamp,
      clockEpoch: metric,
      worldClockEpoch: z.literal(0),
      samples: z
        .array(
          z
            .object({
              sequence: counter,
              sourceNs: counter,
              receivedAt: messageBaseSchema.shape.timestamp,
              speedMmPerSecond: metric,
              yawRateMilliRadPerSecond: metric,
            })
            .strict(),
        )
        .min(6)
        .max(256),
    })
    .strict(),
]);
export const bridgeCancelRequestSchema = eventBase
  .omit({ eventId: true, sessionId: true, journalId: true, sequence: true })
  .extend({
    kind: z.literal("CANCEL_COMMAND"),
    requestId: uuid,
    cancelId: uuid,
    expiresAt: messageBaseSchema.shape.timestamp,
    reason: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.requestId !== request.cancelId)
      context.addIssue({
        code: "custom",
        path: ["requestId"],
        message: "requestId must equal cancelId",
      });
    if (Date.parse(request.expiresAt) !== Date.parse(request.timestamp) + 10000)
      context.addIssue({
        code: "custom",
        path: ["expiresAt"],
        message: "cancel deadline must be ten seconds after acceptance",
      });
  });
export function validCancelDeadline(
  request: z.infer<typeof bridgeCancelRequestSchema>,
) {
  return (
    request.requestId === request.cancelId &&
    Date.parse(request.expiresAt) === Date.parse(request.timestamp) + 10000
  );
}
export const bridgeCancelEventSchema = eventBase
  .extend({
    kind: z.literal("CANCEL"),
    requestId: uuid,
    cancelId: uuid,
    phase: z.enum([
      "RECEIVED",
      "SEND_INTENT",
      "ACCEPTED",
      "REJECTED",
      "UNCERTAIN",
    ]),
    reason: z.enum([
      "RECEIVED",
      "CANCEL_SENT",
      "CANCEL_ACCEPTED",
      "CANCEL_REJECTED",
      "NO_GOAL_CANCELING",
      "UNKNOWN_GOAL",
      "ALREADY_TERMINAL",
      "EXPIRED",
      "RESPONSE_TIMEOUT",
      "SERVER_CHANGED",
      "SCOPE_MISMATCH",
      "BRIDGE_RESTART",
      "RESULT_INVALID",
    ]),
    attempt: z.number().int().min(0).max(3),
    rawResponse: z
      .object({
        hash: digest,
        bytes: metric,
        cdr: z
          .string()
          .regex(/^[A-Za-z0-9+/]+={0,2}$/)
          .max(8192)
          .optional(),
      })
      .strict()
      .optional(),
    response: z
      .object({
        returnCode: z.number().int().min(0).max(3),
        goalsCanceling: z.array(uuid).max(1),
        cdr: z
          .string()
          .regex(/^[A-Za-z0-9+/]+={0,2}$/)
          .max(8192),
        hash: digest,
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((event, context) => {
    const fail = () =>
      context.addIssue({
        code: "custom",
        message: "cancel phase, attempt and response must agree",
      });
    if (event.requestId !== event.cancelId) fail();
    if (
      event.phase === "RECEIVED" &&
      (event.attempt !== 0 || event.reason !== "RECEIVED" || event.response)
    )
      fail();
    if (
      event.phase === "SEND_INTENT" &&
      (event.attempt === 0 || event.reason !== "CANCEL_SENT" || event.response)
    )
      fail();
    if (
      event.phase === "ACCEPTED" &&
      (event.attempt === 0 ||
        event.reason !== "CANCEL_ACCEPTED" ||
        !event.response ||
        event.response.returnCode !== 0 ||
        event.response.goalsCanceling.length !== 1 ||
        event.response.goalsCanceling[0] !== event.goalId)
    )
      fail();
    if (
      event.phase === "REJECTED" &&
      (event.attempt === 0 ||
        !event.response ||
        event.response.goalsCanceling.length !== 0 ||
        event.reason !==
          [
            "NO_GOAL_CANCELING",
            "CANCEL_REJECTED",
            "UNKNOWN_GOAL",
            "ALREADY_TERMINAL",
          ][event.response.returnCode])
    )
      fail();
    if (
      event.phase === "UNCERTAIN" &&
      (event.response ||
        ![
          "EXPIRED",
          "RESPONSE_TIMEOUT",
          "SERVER_CHANGED",
          "SCOPE_MISMATCH",
          "BRIDGE_RESTART",
          "RESULT_INVALID",
        ].includes(event.reason))
    )
      fail();
  });
export type BridgeCancelRequest = z.infer<typeof bridgeCancelRequestSchema>;
export type BridgeCancelEvent = z.infer<typeof bridgeCancelEventSchema>;
const bridgeHealthBaseSchema = z
  .object({
    ...messageBaseSchema.shape,
    kind: z.literal("ROS_HEALTH"),
    eventId: uuid,
    sessionId: uuid,
    journalId: uuid,
    sequence: counter,
    configurationId: digest,
    serverInstanceId: uuid.nullable(),
    mqttConnected: z.boolean(),
    mqttSubscribed: z.boolean(),
    rosAvailable: z.boolean(),
    observationsFresh: z.boolean(),
    ready: z.boolean(),
    reason: z.enum([
      "READY",
      "MQTT_UNAVAILABLE",
      "ROS_UNAVAILABLE",
      "OBSERVATIONS_STALE",
      "GOAL_UNRESOLVED",
      "ADAPTER_NOT_READY",
    ]),
    adapterReason: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
      .nullable(),
    pendingGoal: z
      .object({
        commandId: uuid,
        goalId: uuid,
        state: z.enum([
          "READY",
          "SEND_INTENT",
          "ACCEPTED",
          "RUNNING",
          "UNCERTAIN",
          "SUCCEEDED",
          "FAILED",
          "CANCELLED",
        ]),
        reason: bridgeReasonSchema.nullable(),
        queryCount: z.number().int().min(0).max(5),
        resultDeadline: messageBaseSchema.shape.timestamp,
        humanReviewRequired: z.boolean(),
      })
      .strict()
      .nullable(),
    telemetryDropped: metric,
    recordLimit: z.number().int().min(1).max(10000),
    byteLimit: z.number().int().min(1).max(33554432),
  })
  .strict();
export const bridgeHealthEventSchema = z.discriminatedUnion("ready", [
  bridgeHealthBaseSchema.extend({ ready: z.literal(false) }),
  bridgeHealthBaseSchema.extend({
    ready: z.literal(true),
    reason: z.literal("READY"),
    mqttConnected: z.literal(true),
    mqttSubscribed: z.literal(true),
    rosAvailable: z.literal(true),
    observationsFresh: z.literal(true),
    serverInstanceId: uuid,
    pendingGoal: z.null(),
  }),
]);
export type BridgeHealthEvent = z.infer<typeof bridgeHealthEventSchema>;
export const simulationEvidenceBatchSchema = z
  .object({
    worldInstanceId: uuid,
    clockEpoch: metric,
    fromSequence: metric,
    expectedSamples: z.literal(10),
    missingSamples: z.number().int().min(0).max(10),
    contactThroughNs: metric.nullable(),
    contactCoverage: z.enum(["CLEAR", "CONTACT", "UNKNOWN"]),
    samples: z
      .array(
        z
          .object({
            sourceSequence: metric,
            sourceNs: counter,
            observedAt: messageBaseSchema.shape.timestamp,
            goalId: uuid.nullable(),
            poseMm: vector,
            orientationMillionths: vector.extend({
              w: z.number().int().safe(),
            }),
            linearMmPerSecond: vector,
            angularMilliRadPerSecond: vector,
            speedMmPerSecond: metric,
            yawRateMilliRadPerSecond: metric,
            batteryBasisPoints: z.number().int().min(0).max(10000).nullable(),
            mode: z.enum(["HOLD", "RETURNING_HOME", "UNKNOWN"]),
            constraint: adapterRejectionReasonSchema.nullable(),
            contact: z.enum(["CLEAR", "CONTACT", "UNKNOWN"]),
          })
          .strict(),
      )
      .max(10),
    poseFrame: z.string().max(192),
    velocityFrame: z.string().max(192),
  })
  .strict();
export const simulationEvidenceEventSchema = z
  .object({
    ...messageBaseSchema.shape,
    schemaVersion: z.literal(2),
    kind: z.literal("SIMULATION_EVIDENCE"),
    eventId: uuid,
    sessionId: uuid,
    journalId: uuid,
    sequence: counter,
    configurationId: digest,
    adapterConfigurationId: digest,
    serverInstanceId: uuid,
    inputOverflow: z.boolean(),
    batch: simulationEvidenceBatchSchema,
  })
  .strict();
export type SimulationEvidenceEvent = z.infer<
  typeof simulationEvidenceEventSchema
>;
export const bridgeEventMessageSchema = z.union([
  bridgeHealthEventSchema,
  bridgeCancelEventSchema,
  bridgeConfigurationEventSchema,
  bridgeActionEventSchema,
  simulationEvidenceEventSchema,
]);
export type BridgeActionEvent = z.infer<typeof bridgeActionEventSchema>;
export type BridgeConfigurationEvent = z.infer<
  typeof bridgeConfigurationEventSchema
>;
export const bridgeReceiptMessageSchema = z
  .object({
    ...messageBaseSchema.shape,
    eventId: uuid,
    payloadHash: digest,
    status: z.literal("STORED"),
  })
  .strict();
export const bridgeDesiredSchema = z
  .object({ revision: counter, configurationId: digest })
  .strict();

// 構成にはsafe integerのみを使う。Pythonと同じキー順・UTF-8で識別する。
export function canonicalBridgeJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value))
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map(canonicalBridgeJson).join(",")}]`;
  if (typeof value === "object")
    return `{${Object.entries(value!)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalBridgeJson(v)}`)
      .join(",")}}`;
  throw new TypeError("configuration contains unsupported JSON value");
}
export function supportsBridgeOperation(
  configuration: BridgeConfiguration,
  operation: string,
): boolean {
  return (
    configuration.bridge.status === "KNOWN" &&
    configuration.adapter.status === "KNOWN" &&
    configuration.runtime.status === "KNOWN" &&
    configuration.operatingPolicy.status === "KNOWN" &&
    configuration.safetyConfig.status === "KNOWN" &&
    configuration.profile.definition.operations.some(
      (o) => o.command === operation,
    )
  );
}
export type BridgeConfiguration = z.infer<typeof bridgeConfigurationSchema>;
export type BridgeEventMessage = z.infer<typeof bridgeEventMessageSchema>;
export type BridgeReceiptMessage = z.infer<typeof bridgeReceiptMessageSchema>;
