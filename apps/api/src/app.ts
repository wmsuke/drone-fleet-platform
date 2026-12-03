import { registerTaskRoutes } from "./task-routes.js";
import type { createTaskRepository } from "@drone-fleet/database";
import cors from "@fastify/cors";
import { registerRosCancelRoutes } from "./ros-cancel-routes.js";
import { registerBridgeRoutes } from "./bridge-routes.js";
import type { BridgeRepository } from "@drone-fleet/database";
import { registerDeploymentRoutes } from "./deployment-routes.js";
import type { DeploymentRepository } from "./deployment-repository.js";
import { OtaReservationError } from "./device-reservation.js";
import { RosCommandError } from "@drone-fleet/database";
import type { Database } from "@drone-fleet/database";
import {
  registerReleaseRoutes,
  type ReleaseOptions,
} from "./release-routes.js";
import { registerAuditHooks } from "./audit.js";
import { registerAuditQueryRoutes } from "./audit-query-routes.js";
import type { AuditQueryRepository } from "./audit-query-repository.js";
import { registerFleetOperationRoutes } from "./fleet-operation-routes.js";
import { registerAlertRoutes } from "./alert-routes.js";
import type { AlertRepository } from "./alert-repository.js";
import type { FleetOperationRepository } from "./fleet-operation-repository.js";
import { registerGroupRoutes } from "./group-routes.js";
import type { GroupRepository } from "./group-repository.js";
import Fastify, { type FastifyInstance } from "fastify";

import type { DeviceRepository } from "./repository.js";
import { DeviceNotFoundError, type CommandService } from "./command-service.js";
import {
  commandRequestSchema,
  commandHistoryResponseSchema,
  commandResponseSchema,
  deviceDetailSchema,
  deviceIdSchema,
  deviceListResponseSchema,
  telemetryHistoryResponseSchema,
  telemetryLimitSchema,
  rosObservationHistoryItemSchema,
} from "./schema.js";

const DEFAULT_TELEMETRY_LIMIT = 100;
const DEFAULT_COMMAND_LIMIT = 100;

export function buildApi(
  repository: DeviceRepository,
  commandService: CommandService,
  options: {
    taskRepository?: ReturnType<typeof createTaskRepository>;
    taskAdmissionEnabled?: boolean;
    bridgeRepository?: BridgeRepository;
    dashboardOrigin?: string | null;
    releases?: ReleaseOptions;
    deploymentRepository?: DeploymentRepository;
    outboxStatus?: () => Promise<unknown>;
    groupRepository?: GroupRepository;
    auditDatabase?: Database;
    auditQueryRepository?: AuditQueryRepository;
    alertRepository?: AlertRepository;
    fleetOperationRepository?: FleetOperationRepository;
  } = {},
): FastifyInstance {
  const app = Fastify();
  if (options.taskRepository)
    registerTaskRoutes(
      app,
      options.taskRepository,
      options.taskAdmissionEnabled === true,
    );
  if (options.bridgeRepository) {
    registerBridgeRoutes(app, options.bridgeRepository);
    registerRosCancelRoutes(app, options.bridgeRepository.cancellations);
  }
  if (options.deploymentRepository)
    registerDeploymentRoutes(app, options.deploymentRepository);
  if (options.releases) registerReleaseRoutes(app, options.releases);
  if (options.auditDatabase) registerAuditHooks(app, options.auditDatabase);
  if (options.auditQueryRepository)
    registerAuditQueryRoutes(app, options.auditQueryRepository);
  if (options.fleetOperationRepository)
    registerFleetOperationRoutes(app, options.fleetOperationRepository);
  if (options.alertRepository)
    registerAlertRoutes(app, options.alertRepository);
  if (options.groupRepository)
    registerGroupRoutes(app, options.groupRepository);
  if (options.outboxStatus)
    app.get("/command-outbox/status", options.outboxStatus);
  if (
    options.dashboardOrigin !== undefined &&
    options.dashboardOrigin !== null
  ) {
    const dashboardOrigin = options.dashboardOrigin;
    void app.register(cors, {
      exposedHeaders: ["X-Request-Id"],
      methods: ["GET", "HEAD", "POST", "PATCH", "DELETE"],
      origin(origin, callback) {
        callback(null, origin === dashboardOrigin);
      },
    });
  }

  app.get("/devices", async () => {
    const devices = await repository.list();
    return deviceListResponseSchema.parse(devices);
  });

  if (repository.observationHistory)
    app.get<{ Params: { deviceId: string }; Querystring: { limit?: string } }>(
      "/devices/:deviceId/observations",
      async (request, reply) => {
        const deviceId = deviceIdSchema.safeParse(request.params.deviceId);
        const limit =
          request.query.limit === undefined
            ? { success: true as const, data: 100 }
            : telemetryLimitSchema.safeParse(request.query.limit);
        if (!deviceId.success || !limit.success)
          return reply.code(400).send({ error: "Invalid request" });
        const rows = await repository.observationHistory!(
          deviceId.data,
          limit.data,
        );
        if (rows === null)
          return reply.code(404).send({ error: "Device not found" });
        return rows.map((row) => rosObservationHistoryItemSchema.parse(row));
      },
    );

  app.get<{ Params: { deviceId: string } }>(
    "/devices/:deviceId",
    async (request, reply) => {
      const parsedDeviceId = deviceIdSchema.safeParse(request.params.deviceId);
      if (!parsedDeviceId.success) {
        return reply.code(400).send({ error: "deviceIdの形式が不正です" });
      }
      const device = await repository.findById(parsedDeviceId.data);
      if (device === null) {
        return reply.code(404).send({ error: "deviceが見つかりません" });
      }
      return deviceDetailSchema.parse(device);
    },
  );

  app.get<{
    Params: { deviceId: string };
    Querystring: { limit?: string };
  }>("/devices/:deviceId/telemetry", async (request, reply) => {
    const parsedDeviceId = deviceIdSchema.safeParse(request.params.deviceId);
    if (!parsedDeviceId.success) {
      return reply.code(400).send({ error: "deviceIdの形式が不正です" });
    }
    const parsedLimit =
      request.query.limit === undefined
        ? { success: true as const, data: DEFAULT_TELEMETRY_LIMIT }
        : telemetryLimitSchema.safeParse(request.query.limit);
    if (!parsedLimit.success) {
      return reply.code(400).send({ error: "limitは1から1000の整数です" });
    }
    const history = await repository.telemetryHistory(
      parsedDeviceId.data,
      parsedLimit.data,
    );
    if (history === null) {
      return reply.code(404).send({ error: "deviceが見つかりません" });
    }
    return telemetryHistoryResponseSchema.parse(history);
  });

  app.post<{ Params: { deviceId: string }; Body: unknown }>(
    "/devices/:deviceId/commands",
    async (request, reply) => {
      const parsedDeviceId = deviceIdSchema.safeParse(request.params.deviceId);
      const parsedBody = commandRequestSchema.safeParse(request.body);
      if (!parsedDeviceId.success || !parsedBody.success) {
        return reply.code(400).send({ error: "入力が不正です" });
      }
      try {
        const command = await commandService.send(
          parsedDeviceId.data,
          parsedBody.data.type,
        );
        return reply.code(202).send(commandResponseSchema.parse(command));
      } catch (error) {
        if (error instanceof RosCommandError)
          return reply.code(409).send({ error: error.message });
        if (error instanceof OtaReservationError)
          return reply.code(409).send({ error: "DEVICE_RESERVED_FOR_OTA" });
        if (error instanceof DeviceNotFoundError) {
          return reply.code(404).send({ error: "deviceが見つかりません" });
        }
        throw error;
      }
    },
  );

  app.get<{
    Params: { deviceId: string };
    Querystring: { limit?: string };
  }>("/devices/:deviceId/commands", async (request, reply) => {
    const parsedDeviceId = deviceIdSchema.safeParse(request.params.deviceId);
    if (!parsedDeviceId.success) {
      return reply.code(400).send({ error: "deviceIdの形式が不正です" });
    }
    const parsedLimit =
      request.query.limit === undefined
        ? { success: true as const, data: DEFAULT_COMMAND_LIMIT }
        : telemetryLimitSchema.safeParse(request.query.limit);
    if (!parsedLimit.success) {
      return reply.code(400).send({ error: "limitは1から1000の整数です" });
    }
    const history = await commandService.history(
      parsedDeviceId.data,
      parsedLimit.data,
    );
    if (history === null) {
      return reply.code(404).send({ error: "deviceが見つかりません" });
    }
    return commandHistoryResponseSchema.parse(history);
  });

  return app;
}
