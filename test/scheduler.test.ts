import { describe, expect, it } from "vitest";
import { GoalScheduler, type SchedulerDependencies } from "../src/scheduler.js";
import { cloneGoalState, createGoalState, createRuntimeState, type GoalState } from "../src/state.js";

const contract = { objective: "goal", criteria: ["goal"], constraints: [], verification: [] };

function fixture(overrides: Partial<GoalState> = {}) {
  let goal: GoalState | null = { ...createGoalState(contract, { goalId: "g", maxIterations: 20 }), ...overrides };
  const runtime = createRuntimeState();
  const queue: Array<() => void> = [];
  const sends: Array<{ id: string; generation: number; initial: boolean }> = [];
  const transitions: Array<{ status: string; reason: string }> = [];
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  const deps: SchedulerDependencies = {
    runtime,
    getGoal: () => goal,
    finalizeIteration: (state) => ({ ...cloneGoalState(state), iterationCount: state.iterationCount + 1 }),
    persistIteration: (state) => {
      goal = cloneGoalState(state);
    },
    transition: (status, reason) => {
      if (goal) goal = { ...goal, status, statusReason: reason };
      runtime.activeGeneration += 1;
      runtime.continuationScheduled = false;
      transitions.push({ status, reason });
    },
    sendContinuation: (state, generation, initial) => sends.push({ id: state.goalId, generation, initial }),
    queue: (callback) => queue.push(callback),
    scheduleTimer: (callback) => {
      const handle = {} as ReturnType<typeof setTimeout>;
      timers.set(handle, callback);
      return handle;
    },
    clearTimer: (handle) => {
      timers.delete(handle);
    },
    watchdogMs: 5_000,
  };
  const scheduler = new GoalScheduler(deps);
  let idle = true;
  let pending = false;
  const ctx = { isIdle: () => idle, hasPendingMessages: () => pending };
  return {
    scheduler,
    runtime,
    queue,
    sends,
    transitions,
    ctx,
    get goal() {
      return goal;
    },
    setGoal(value: GoalState | null) {
      goal = value;
    },
    setIdle(value: boolean) {
      idle = value;
    },
    setPending(value: boolean) {
      pending = value;
    },
    fireWatchdog() {
      const callbacks = [...timers.values()];
      timers.clear();
      callbacks.forEach((callback) => callback());
    },
  };
}

describe("agent_settled continuation scheduler", () => {
  it("schedules at most one continuation for duplicate settled callbacks", () => {
    const f = fixture();
    f.scheduler.onAgentSettled(f.ctx);
    f.scheduler.onAgentSettled(f.ctx);
    expect(f.sends).toHaveLength(0);
    f.queue.splice(0).forEach((callback) => callback());
    expect(f.sends).toHaveLength(1);
    expect(f.goal?.iterationCount).toBe(1);
  });

  it("gives pending user/extension messages priority", () => {
    const f = fixture();
    f.setPending(true);
    f.scheduler.onAgentSettled(f.ctx);
    f.queue[0]?.();
    expect(f.sends).toHaveLength(0);
    expect(f.goal?.iterationCount).toBe(1);
  });

  it("ignores a callback from a replaced goal", () => {
    const f = fixture();
    f.scheduler.onAgentSettled(f.ctx);
    f.setGoal(createGoalState(contract, { goalId: "replacement" }));
    f.runtime.activeGeneration += 1;
    f.queue[0]?.();
    expect(f.sends).toHaveLength(0);
    expect(f.goal?.iterationCount).toBe(0);
  });

  it("stops exactly at the iteration budget", () => {
    const f = fixture({ maxIterations: 1 });
    f.scheduler.onAgentSettled(f.ctx);
    f.queue[0]?.();
    expect(f.sends).toHaveLength(0);
    expect(f.transitions[0]?.status).toBe("budget_limited");
    expect(f.goal?.iterationCount).toBe(1);
  });

  it("stops on token and no-progress limits", () => {
    const token = fixture({ tokenBudget: 10, cumulativeInputTokens: 10 });
    token.scheduler.onAgentSettled(token.ctx);
    token.queue[0]?.();
    expect(token.transitions[0]?.reason).toMatch(/Token budget/);

    const progress = fixture({ noProgressIterations: 3, maxNoProgressIterations: 3 });
    progress.scheduler.onAgentSettled(progress.ctx);
    progress.queue[0]?.();
    expect(progress.transitions[0]?.status).toBe("blocked");
  });

  it("starts one initial turn and latches it", () => {
    const f = fixture();
    expect(f.scheduler.scheduleInitial(f.ctx)).toBe(true);
    expect(f.scheduler.scheduleInitial(f.ctx)).toBe(false);
    expect(f.sends).toEqual([{ id: "g", generation: 1, initial: true }]);
    f.scheduler.onAgentStarted();
    f.fireWatchdog();
    expect(f.transitions).toHaveLength(0);
  });

  it("enforces budgets before an initial or resumed turn", () => {
    const turns = fixture({ iterationCount: 2, maxIterations: 2 });
    expect(turns.scheduler.scheduleInitial(turns.ctx)).toBe(false);
    expect(turns.transitions[0]?.status).toBe("budget_limited");
    expect(turns.sends).toHaveLength(0);

    const tokens = fixture({ tokenBudget: 10, cumulativeInputTokens: 10 });
    expect(tokens.scheduler.scheduleInitial(tokens.ctx)).toBe(false);
    expect(tokens.transitions[0]?.reason).toMatch(/Token budget/);
    expect(tokens.sends).toHaveLength(0);
  });

  it("pauses if scheduling never produces agent_start", () => {
    const f = fixture();
    expect(f.scheduler.scheduleInitial(f.ctx)).toBe(true);
    f.fireWatchdog();
    expect(f.transitions[0]).toMatchObject({ status: "paused" });
    expect(f.runtime.continuationScheduled).toBe(false);
  });
});
