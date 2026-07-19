import { totalGoalTokens, type GoalState, type GoalStatus, type RuntimeState } from "./state.js";

export interface SchedulerContext {
  isIdle(): boolean;
  hasPendingMessages(): boolean;
}

export interface SchedulerDependencies {
  runtime: RuntimeState;
  getGoal(): GoalState | null;
  finalizeIteration(state: GoalState): GoalState;
  persistIteration(state: GoalState): void;
  transition(status: Exclude<GoalStatus, "active">, reason: string): void;
  sendContinuation(state: GoalState, generation: number, initial: boolean): void;
  queue(callback: () => void): void;
  scheduleTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimer(handle: ReturnType<typeof setTimeout>): void;
  watchdogMs: number;
}

export class GoalScheduler {
  constructor(private readonly dependencies: SchedulerDependencies) {}

  onAgentSettled(ctx: SchedulerContext): void {
    const observed = this.dependencies.getGoal();
    if (!observed || observed.status !== "active") return;
    const identity = {
      goalId: observed.goalId,
      revision: observed.revision,
      generation: this.dependencies.runtime.activeGeneration,
    };

    this.dependencies.queue(() => {
      const runtime = this.dependencies.runtime;
      const current = this.dependencies.getGoal();
      if (
        runtime.shuttingDown ||
        runtime.evaluatorRunning ||
        runtime.continuationScheduled ||
        !current ||
        current.status !== "active" ||
        current.goalId !== identity.goalId ||
        current.revision !== identity.revision ||
        runtime.activeGeneration !== identity.generation
      ) {
        return;
      }

      const updated = this.dependencies.finalizeIteration(current);
      this.dependencies.persistIteration(updated);
      const latest = this.dependencies.getGoal();
      if (!latest || latest.status !== "active") return;

      if (this.enforceLimits(latest)) return;

      // A user message, retry, compaction retry, or another extension's queued
      // work always wins. Its eventual agent_settled event can schedule us later.
      if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
      this.send(latest, identity.generation, false);
    });
  }

  scheduleInitial(ctx: SchedulerContext): boolean {
    const runtime = this.dependencies.runtime;
    const goal = this.dependencies.getGoal();
    if (
      runtime.shuttingDown ||
      runtime.evaluatorRunning ||
      runtime.continuationScheduled ||
      !goal ||
      goal.status !== "active" ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages()
    ) {
      return false;
    }
    if (this.enforceLimits(goal)) return false;
    return this.send(goal, runtime.activeGeneration, true);
  }

  onAgentStarted(): void {
    this.cancelScheduled();
  }

  cancelScheduled(): void {
    const runtime = this.dependencies.runtime;
    if (runtime.continuationWatchdog !== undefined) {
      this.dependencies.clearTimer(runtime.continuationWatchdog);
      runtime.continuationWatchdog = undefined;
    }
    runtime.continuationScheduled = false;
  }

  private enforceLimits(goal: GoalState): boolean {
    if (goal.iterationCount >= goal.maxIterations) {
      this.dependencies.transition(
        "budget_limited",
        `Iteration budget reached (${goal.iterationCount}/${goal.maxIterations})`,
      );
      return true;
    }
    if (goal.tokenBudget !== undefined && totalGoalTokens(goal) >= goal.tokenBudget) {
      this.dependencies.transition(
        "budget_limited",
        `Token budget reached (${totalGoalTokens(goal)}/${goal.tokenBudget})`,
      );
      return true;
    }
    if (goal.noProgressIterations >= goal.maxNoProgressIterations) {
      this.dependencies.transition(
        "blocked",
        `No material progress detected for ${goal.noProgressIterations} consecutive iterations`,
      );
      return true;
    }
    return false;
  }

  private send(goal: GoalState, generation: number, initial: boolean): boolean {
    const runtime = this.dependencies.runtime;
    this.cancelScheduled();
    runtime.continuationScheduled = true;
    runtime.continuationWatchdog = this.dependencies.scheduleTimer(() => {
      runtime.continuationWatchdog = undefined;
      const current = this.dependencies.getGoal();
      if (
        !runtime.continuationScheduled ||
        runtime.shuttingDown ||
        !current ||
        current.status !== "active" ||
        current.goalId !== goal.goalId ||
        current.revision !== goal.revision ||
        runtime.activeGeneration !== generation
      ) {
        return;
      }
      runtime.continuationScheduled = false;
      this.dependencies.transition(
        "paused",
        `${initial ? "Initial worker turn" : "Goal continuation"} was queued but no agent run started`,
      );
    }, this.dependencies.watchdogMs);

    try {
      this.dependencies.sendContinuation(goal, generation, initial);
      return true;
    } catch (error) {
      this.cancelScheduled();
      this.dependencies.transition(
        "paused",
        `Unable to schedule ${initial ? "initial worker turn" : "continuation"}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }
}
