import {
  otaReservations,
  taskReservations,
  RosCommandError,
  type Database,
} from "@drone-fleet/database";
import { and, inArray, isNotNull, sql } from "drizzle-orm";

export class OtaReservationError extends Error {
  constructor() {
    super("DEVICE_RESERVED_FOR_OTA");
  }
}

// 呼出側は同じtransactionで対象device rowをASCII順にlockしてから確認する。
export async function assertNotDeviceReserved(
  tx: Pick<Database, "select" | "execute">,
  ids: string[],
) {
  const task = tx
    .select({ id: taskReservations.deviceId })
    .from(taskReservations)
    .where(
      and(
        inArray(taskReservations.deviceId, ids),
        isNotNull(taskReservations.taskId),
      ),
    );
  const ota = tx
    .select({ id: otaReservations.deviceId })
    .from(otaReservations)
    .where(inArray(otaReservations.deviceId, ids));
  const [reservations] = await tx.execute<{ task: boolean; ota: boolean }>(
    sql`SELECT EXISTS (${task}) AS task, EXISTS (${ota}) AS ota`,
  );
  if (reservations?.task) throw new RosCommandError("DEVICE_RESERVED_FOR_TASK");
  if (reservations?.ota) throw new OtaReservationError();
}
