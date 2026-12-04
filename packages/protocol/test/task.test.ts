import { describe, expect, it } from "vitest";
import { taskModelContextSchema } from "../src/task.js";

describe("Task model evidence", () => {
  it("distinguishes no model use from an unreported version", () => {
    for (const model of [
      { status: "NOT_APPLICABLE", reason: "NOT_USED" },
      { status: "UNKNOWN", reason: "VERSION_UNREPORTED" },
    ]) {
      expect(taskModelContextSchema.parse({ model, modelRefs: [] })).toEqual({
        model,
        modelRefs: [],
      });
      expect(
        taskModelContextSchema.safeParse({
          model,
          modelRefs: [{ id: "unverified-model", version: "1.0.0" }],
        }).success,
      ).toBe(false);
    }
  });

  it("rejects conflating the status with the wrong reason", () => {
    expect(
      taskModelContextSchema.safeParse({
        model: { status: "NOT_APPLICABLE", reason: "VERSION_UNREPORTED" },
        modelRefs: [],
      }).success,
    ).toBe(false);
  });
});
