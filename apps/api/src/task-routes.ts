import type { FastifyInstance } from "fastify";
import {
  auditContext,
  RosCommandError,
  TaskAdmissionError,
  type createTaskRepository,
} from "@drone-fleet/database";
import { taskIdSchema, taskRequestSchema } from "@drone-fleet/protocol";
import { z } from "zod";

export function registerTaskRoutes(
  app: FastifyInstance,
  repository: ReturnType<typeof createTaskRepository>,
  admissionEnabled: boolean,
) {
  app.post("/tasks", async (request, reply) => {
    if (!admissionEnabled) {
      const context = auditContext.getStore();
      if (context) context.rejectionReason = "TASK_ADMISSION_DISABLED";
      return reply.code(503).send({ error: "TASK_ADMISSION_DISABLED" });
    }
    const body = taskRequestSchema.safeParse(request.body);
    const key = taskIdSchema.safeParse(request.headers["idempotency-key"]);
    if (!body.success || !key.success)
      return reply.code(400).send({ error: "INVALID_TASK_REQUEST" });
    try {
      const task = await repository.create(body.data, key.data);
      return reply
        .code(202)
        .header("Location", `/tasks/${task.taskId}`)
        .send(task);
    } catch (error) {
      if (
        error instanceof TaskAdmissionError ||
        error instanceof RosCommandError
      ) {
        const context = auditContext.getStore();
        if (context) context.rejectionReason = error.message;
        return reply
          .code(error instanceof TaskAdmissionError ? error.status : 409)
          .send({ error: error.message });
      }
      throw error;
    }
  });

  app.get("/tasks/:taskId", async (request, reply) => {
    const params = z.object({ taskId: taskIdSchema }).safeParse(request.params);
    if (!params.success)
      return reply.code(400).send({ error: "INVALID_TASK_ID" });
    const task = await repository.find(params.data.taskId);
    if (!task) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
    return task;
  });
}
