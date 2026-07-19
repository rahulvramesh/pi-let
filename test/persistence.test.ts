import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createSnapshot, GOAL_STATE_ENTRY, restoreGoalFromBranch } from "../src/persistence.js";
import { createGoalState } from "../src/state.js";

function custom(id: string, parentId: string | null, data: unknown): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    customType: GOAL_STATE_ENTRY,
    data,
  } as SessionEntry;
}

const contract = {
  objective: "branch goal",
  criteria: ["branch goal"],
  constraints: [],
  verification: [],
};

describe("branch-scoped persistence", () => {
  it("restores only the latest valid snapshot on the selected branch", () => {
    const created = createGoalState(contract, { goalId: "goal-a", now: 1 });
    const paused = { ...created, status: "paused" as const, updatedAt: 2 };
    const otherBranch = createGoalState({ ...contract, objective: "other" }, { goalId: "goal-b", now: 3 });

    const selectedBranch = [
      custom("a", null, createSnapshot("created", created, undefined, 1)),
      custom("b", "a", createSnapshot("paused", paused, undefined, 2)),
    ];
    const allEntries = [...selectedBranch, custom("c", "a", createSnapshot("created", otherBranch, undefined, 3))];

    expect(restoreGoalFromBranch(selectedBranch)?.goalId).toBe("goal-a");
    expect(restoreGoalFromBranch(selectedBranch)?.status).toBe("paused");
    // Passing all entries would be wrong for a tree; callers must pass getBranch().
    expect(restoreGoalFromBranch(allEntries)?.goalId).toBe("goal-b");
  });

  it("uses a clear tombstone and does not resurrect older state", () => {
    const created = createGoalState(contract, { goalId: "goal-a", now: 1 });
    const branch = [
      custom("a", null, createSnapshot("created", created, undefined, 1)),
      custom("b", "a", createSnapshot("cleared", null, undefined, 2)),
    ];
    expect(restoreGoalFromBranch(branch)).toBeNull();
  });

  it("ignores malformed snapshots", () => {
    expect(restoreGoalFromBranch([custom("a", null, { schemaVersion: 999 })])).toBeNull();
  });
});
