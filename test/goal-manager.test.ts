import { describe, expect, it } from "vitest";
import { GoalManager } from "../src/goal-manager.js";
import { createSnapshot, GOAL_STATE_ENTRY } from "../src/persistence.js";
import { createGoalState, resetRunState } from "../src/state.js";
import { createFakePiHarness } from "./helpers.js";

const contract = { objective: "goal", criteria: ["goal"], constraints: [], verification: [] };

describe("goal manager transitions", () => {
  it("debounces vague blockers for three claims", () => {
    const h = createFakePiHarness();
    const ctx = h.makeContext();
    const manager = new GoalManager(h.pi);
    manager.create(contract, { maxIterations: 20 }, ctx);
    expect(manager.recordBlocker("service unavailable", ["retried"], undefined)).toEqual({
      blocked: false,
      consecutiveIterations: 1,
    });
    // Repeating the tool in one worker run does not advance the debounce.
    expect(manager.recordBlocker("service unavailable", ["duplicate call"], undefined).consecutiveIterations).toBe(1);
    resetRunState(manager.runtime);
    expect(manager.recordBlocker("service unavailable", ["retried again"], undefined).blocked).toBe(false);
    resetRunState(manager.runtime);
    expect(manager.recordBlocker("service unavailable", ["checked status"], undefined).blocked).toBe(true);
    expect(manager.getGoal()?.status).toBe("blocked");
  });

  it("accepts a concrete required user action immediately", () => {
    const h = createFakePiHarness();
    const ctx = h.makeContext();
    const manager = new GoalManager(h.pi);
    manager.create(contract, { maxIterations: 20 }, ctx);
    const result = manager.recordBlocker("credentials missing", ["checked environment"], "provide API_TOKEN");
    expect(result.blocked).toBe(true);
    expect(manager.getGoal()?.statusReason).toContain("provide API_TOKEN");
  });

  it("restores persisted active work as paused", () => {
    const h = createFakePiHarness();
    const ctx = h.makeContext();
    const active = createGoalState(contract, { goalId: "persisted" });
    h.pi.appendEntry(GOAL_STATE_ENTRY, createSnapshot("created", active));
    const manager = new GoalManager(h.pi);
    manager.restore(h.entries, ctx);
    expect(manager.getGoal()).toMatchObject({ goalId: "persisted", status: "paused" });
  });

  it("archives a goal and prevents resuming it", async () => {
    const h = createFakePiHarness();
    const ctx = h.makeContext();
    const manager = new GoalManager(h.pi);
    manager.create(contract, {}, ctx);
    manager.archive(ctx);
    expect(manager.getGoal()?.status).toBe("archived");
    expect(await manager.resume(ctx)).toBe(false);
  });

  it("clear invalidates generations and writes a branch tombstone", () => {
    const h = createFakePiHarness();
    const ctx = h.makeContext();
    const manager = new GoalManager(h.pi);
    manager.create(contract, { maxIterations: 20 }, ctx);
    const generation = manager.runtime.activeGeneration;
    manager.clear(ctx);
    expect(manager.runtime.activeGeneration).toBeGreaterThan(generation);
    expect(manager.getGoal()).toBeNull();
    const latest = h.entries.filter((entry) => entry.type === "custom" && entry.customType === GOAL_STATE_ENTRY).at(-1);
    expect(latest?.type === "custom" ? (latest.data as { state: unknown }).state : "missing").toBeNull();
  });
});
