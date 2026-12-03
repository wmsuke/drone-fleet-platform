import {
  createDatabase,
  createBridgeRepository,
  createTaskRepository,
} from "@drone-fleet/database";
import { createReleaseRepository } from "./release-repository.js";
import { createOtaMonitor } from "./ota-monitor.js";
import { createDeploymentRepository } from "./deployment-repository.js";
import { createDeploymentRecovery } from "./deployment-control.js";

import { buildApi } from "./app.js";
import {
  createFleetOperationRepository,
  loadFleetOperationOptions,
} from "./fleet-operation-repository.js";
import { createGroupRepository } from "./group-repository.js";
import { createAlertRepository } from "./alert-repository.js";
import { createAuditQueryRepository } from "./audit-query-repository.js";
import { createCommandOutbox, loadOutboxOptions } from "./command-outbox.js";
import { createOutboxPublisher } from "./outbox-publisher.js";
import { createCommandRepository } from "./command-repository.js";
import { createCommandService } from "./command-service.js";
import { loadApiConfig } from "./config.js";
import { createApiMqttConnectionConfig } from "./mqtt-transport.js";
import { createDeviceRepository } from "./repository.js";
import { createShutdown } from "./shutdown.js";

async function main(): Promise<void> {
  if (
    process.env.OTA_ENABLED === "true" &&
    (!process.env.OTA_RELEASE_DIR || !process.env.OTA_TRUST_STORE_PATH)
  )
    throw new Error("OTA_ENABLEDには配信物と信頼根の設定が必要です");
  if (
    Boolean(process.env.OTA_RELEASE_DIR) !==
    Boolean(process.env.OTA_TRUST_STORE_PATH)
  )
    throw new Error(
      "OTA_RELEASE_DIRとOTA_TRUST_STORE_PATHは両方設定してください",
    );
  const config = loadApiConfig();
  const outboxOptions = loadOutboxOptions();
  const fleetOptions = loadFleetOperationOptions();
  const { client, db } = createDatabase();
  let connection;
  try {
    connection = await createApiMqttConnectionConfig(config.mqttTransport);
  } catch (error) {
    await client.end();
    throw error;
  }
  const commandService = createCommandService(createCommandRepository(db));
  const rawPublish = createOutboxPublisher(connection);
  let publishing = Promise.resolve();
  const publish: typeof rawPublish = (...args) => {
    const result = publishing.then(() => rawPublish(...args));
    publishing = result.catch(() => {});
    return result;
  };
  const outbox = createCommandOutbox(client, publish, outboxOptions);
  const bridgeRepository = createBridgeRepository(db);
  const taskRepository = createTaskRepository(db);
  let taskWork: Promise<void> | undefined;
  let cancelWork: Promise<void> | undefined;
  const otaMonitor =
    process.env.OTA_ENABLED === "true" &&
    process.env.OTA_RELEASE_DIR &&
    process.env.OTA_TRUST_STORE_PATH
      ? createOtaMonitor(
          db,
          publish,
          undefined,
          createDeploymentRecovery(db, {
            directory: process.env.OTA_RELEASE_DIR,
            trustStorePath: process.env.OTA_TRUST_STORE_PATH,
          }),
        )
      : undefined;
  const app = buildApi(createDeviceRepository(db), commandService, {
    bridgeRepository,
    taskRepository,
    taskAdmissionEnabled: process.env.TASK_ADMISSION_ENABLED === "true",
    ...(process.env.OTA_RELEASE_DIR && process.env.OTA_TRUST_STORE_PATH
      ? {
          deploymentRepository: createDeploymentRepository(db, {
            directory: process.env.OTA_RELEASE_DIR,
            trustStorePath: process.env.OTA_TRUST_STORE_PATH,
          }),
          releases: {
            repository: createReleaseRepository(db),
            directory: process.env.OTA_RELEASE_DIR,
            trustStorePath: process.env.OTA_TRUST_STORE_PATH,
          },
        }
      : {}),
    auditDatabase: db,
    auditQueryRepository: createAuditQueryRepository(db),
    dashboardOrigin: config.dashboardOrigin,
    outboxStatus: outbox.status,
    groupRepository: createGroupRepository(db),
    alertRepository: createAlertRepository(db),
    fleetOperationRepository: createFleetOperationRepository(db, {
      ...fleetOptions,
      onAccepted: (metrics) =>
        console.info(
          JSON.stringify({ event: "fleet.operation.accepted", ...metrics }),
        ),
    }),
  });

  outbox.start();
  const cancelTimer = setInterval(() => {
    if (!cancelWork)
      cancelWork = bridgeRepository.cancellations
        .dispatch(publish)
        .catch(() => console.error("ROS中断要求を処理できませんでした"))
        .finally(() => {
          cancelWork = undefined;
        });
  }, 250);
  const taskTimer = setInterval(() => {
    taskWork ??= taskRepository
      .reconcile()
      .catch(() => console.error("Taskの状態を照合できませんでした"))
      .finally(() => {
        taskWork = undefined;
      });
  }, 1000);
  otaMonitor?.start();
  const shutdown = createShutdown(app, null, client, {
    async stop() {
      clearInterval(cancelTimer);
      clearInterval(taskTimer);
      await Promise.all([cancelWork, taskWork]);
      await Promise.all([outbox.stop(), otaMonitor?.stop()]);
    },
  });
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  try {
    await app.listen(config);
  } catch (error) {
    await shutdown();
    throw error;
  }
}

void main().catch((error: unknown) => {
  console.error("APIの起動に失敗しました", error);
  process.exitCode = 1;
});
