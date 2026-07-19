import { describe, expect, it } from "vitest";
import { calculateProgress, toolSignature } from "../src/progress.js";
import { createGoalState, createRuntimeState, totalGoalTokens } from "../src/state.js";

const contract = {
  objective: "ship it",
  criteria: ["tests pass"],
  constraints: [],
  verification: [],
};

describe("goal state", () => {
  it("creates an active bounded state", () => {
    const state = createGoalState(contract, { goalId: "g", maxIterations: 7, tokenBudget: 500, now: 10 });
    expect(state).toMatchObject({
      schemaVersion: 1,
      goalId: "g",
      status: "active",
      iterationCount: 0,
      maxIterations: 7,
      tokenBudget: 500,
      judge: { mode: "same" },
    });
    expect(totalGoalTokens(state)).toBe(0);
  });

  it("detects materially repeated cycles", () => {
    const state = createGoalState(contract, { goalId: "g" });
    const runtime = createRuntimeState();
    runtime.runToolSignatures = [toolSignature("read", { path: "src/a.ts" })];
    runtime.runResponseText = "I inspected 2 files and still need to fix the same issue.";
    const first = calculateProgress(state, runtime);
    state.lastProgressFingerprint = first.fingerprint;
    state.lastResponseFingerprint = first.responseFingerprint;
    state.lastNormalizedResponse = first.normalizedResponse;
    state.noProgressIterations = first.noProgressIterations;

    runtime.runResponseText = "I inspected 3 files and still need to fix the same issue.";
    const second = calculateProgress(state, runtime);
    expect(second.materiallySame).toBe(true);
    expect(second.noProgressIterations).toBe(1);
  });
});
