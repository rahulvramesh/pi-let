import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { validateGoalContract } from "./contract.js";
import { cloneGoalState, isGoalState, type GoalState } from "./state.js";

export const GOAL_STATE_ENTRY = "pi-let.goal.state.v1";
export const GOAL_TRANSITION_ENTRY = "pi-let.goal.transition.v1";

export type GoalSnapshotEvent =
  | "created"
  | "updated"
  | "paused"
  | "resumed"
  | "cleared"
  | "restored_paused"
  | "iteration"
  | "verifying"
  | "verifier_rejected"
  | "judge_rejected"
  | "judge_approved"
  | "complete"
  | "blocked"
  | "archived"
  | "budget_limited"
  | "evaluator_error";

const GOAL_SNAPSHOT_EVENTS: ReadonlySet<GoalSnapshotEvent> = new Set([
  "created",
  "updated",
  "paused",
  "resumed",
  "cleared",
  "restored_paused",
  "iteration",
  "verifying",
  "verifier_rejected",
  "judge_rejected",
  "judge_approved",
  "complete",
  "blocked",
  "archived",
  "budget_limited",
  "evaluator_error",
]);

export interface GoalSnapshot {
  schemaVersion: 1;
  event: GoalSnapshotEvent;
  state: GoalState | null;
  reason?: string;
  timestamp: number;
}

export function createSnapshot(
  event: GoalSnapshotEvent,
  state: GoalState | null,
  reason?: string,
  now = Date.now(),
): GoalSnapshot {
  return {
    schemaVersion: 1,
    event,
    state: state ? cloneGoalState(state) : null,
    ...(reason === undefined ? {} : { reason }),
    timestamp: now,
  };
}

export function isGoalSnapshot(value: unknown): value is GoalSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<GoalSnapshot>;
  if (
    snapshot.schemaVersion !== 1 ||
    typeof snapshot.event !== "string" ||
    !GOAL_SNAPSHOT_EVENTS.has(snapshot.event as GoalSnapshotEvent) ||
    typeof snapshot.timestamp !== "number" ||
    !Number.isFinite(snapshot.timestamp) ||
    snapshot.timestamp < 0
  ) {
    return false;
  }
  if (snapshot.state === null) return snapshot.event === "cleared";
  if (!isGoalState(snapshot.state)) return false;
  try {
    validateGoalContract(snapshot.state.contract);
    return true;
  } catch {
    return false;
  }
}

export function restoreGoalFromBranch(branch: readonly SessionEntry[]): GoalState | null {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry?.type !== "custom" || entry.customType !== GOAL_STATE_ENTRY) continue;
    if (!isGoalSnapshot(entry.data)) continue;
    if (!entry.data.state) return null;
    const state = cloneGoalState(entry.data.state);
    state.contract = validateGoalContract(state.contract);
    return state;
  }
  return null;
}

export interface GoalTransitionDisplay {
  event: GoalSnapshotEvent;
  goalId?: string;
  status?: string;
  objective?: string;
  reason?: string;
  timestamp: number;
}

export function transitionDisplay(snapshot: GoalSnapshot): GoalTransitionDisplay {
  return {
    event: snapshot.event,
    ...(snapshot.state?.goalId === undefined ? {} : { goalId: snapshot.state.goalId }),
    ...(snapshot.state?.status === undefined ? {} : { status: snapshot.state.status }),
    ...(snapshot.state?.contract.objective === undefined ? {} : { objective: snapshot.state.contract.objective }),
    ...(snapshot.reason === undefined ? {} : { reason: snapshot.reason }),
    timestamp: snapshot.timestamp,
  };
}
