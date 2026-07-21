import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { GoalContract } from "./contract.js";
import {
  createSnapshot,
  GOAL_STATE_ENTRY,
  GOAL_TRANSITION_ENTRY,
  restoreGoalFromBranch,
  transitionDisplay,
  type GoalSnapshotEvent,
} from "./persistence.js";
import { calculateProgress } from "./progress.js";
import { buildContinuationMessage } from "./prompt.js";
import { GoalScheduler } from "./scheduler.js";
import {
  cloneGoalState,
  createGoalState,
  createRuntimeState,
  type GoalState,
  type GoalStatus,
  type RuntimeState,
} from "./state.js";
import {
  CONTINUATION_MESSAGE,
  formatGoalReport,
  formatTerminalTransition,
  REPORT_MESSAGE,
  updateGoalUi,
} from "./ui.js";

export interface GoalManagerOptions {
  queue?: (callback: () => void) => void;
  now?: () => number;
  watchdogMs?: number;
  scheduleTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface GoalCreationBehavior {
  /** Commands abort in-flight work; goal_set must finish inside the run that invoked it. */
  abortCurrentRun?: boolean;
}

export class GoalManager {
  private goal: GoalState | null = null;
  readonly runtime: RuntimeState = createRuntimeState();
  readonly scheduler: GoalScheduler;
  private context: ExtensionContext | undefined;
  private readonly now: () => number;

  constructor(
    private readonly pi: ExtensionAPI,
    options: GoalManagerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.scheduler = new GoalScheduler({
      runtime: this.runtime,
      getGoal: () => this.goal,
      finalizeIteration: (state) => this.finalizeIteration(state),
      persistIteration: (state) => this.setAndPersist("iteration", state, undefined, false),
      transition: (status, reason) => this.transition(status, reason),
      sendContinuation: (state, generation, initial) => {
        this.pi.sendMessage(
          {
            customType: CONTINUATION_MESSAGE,
            content: buildContinuationMessage(state, initial),
            display: false,
            details: { goalId: state.goalId, revision: state.revision, generation },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      },
      queue: options.queue ?? queueMicrotask,
      scheduleTimer:
        options.scheduleTimer ??
        ((callback, delayMs) => {
          const handle = setTimeout(callback, delayMs);
          handle.unref();
          return handle;
        }),
      clearTimer: options.clearTimer ?? clearTimeout,
      watchdogMs: options.watchdogMs ?? 5_000,
    });
  }

  setContext(ctx: ExtensionContext): void {
    this.context = ctx;
  }

  getGoal(): GoalState | null {
    return this.goal ? cloneGoalState(this.goal) : null;
  }

  getMutableGoal(): GoalState | null {
    return this.goal;
  }

  isCurrent(goalId: string, revision: number, generation: number): boolean {
    return Boolean(
      this.goal?.status === "active" &&
      this.goal.goalId === goalId &&
      this.goal.revision === revision &&
      this.runtime.activeGeneration === generation &&
      !this.runtime.shuttingDown
    );
  }

  restore(branch: readonly SessionEntry[], ctx: ExtensionContext): GoalState | null {
    this.setContext(ctx);
    this.invalidateRuntime();
    this.runtime.shuttingDown = false;
    this.goal = restoreGoalFromBranch(branch);
    if (this.goal?.status === "active") {
      const restored = cloneGoalState(this.goal);
      restored.status = "paused";
      restored.statusReason = "Restored safely; run /goal resume to continue autonomous work";
      restored.updatedAt = this.now();
      this.setAndPersist("restored_paused", restored, restored.statusReason);
    } else {
      updateGoalUi(ctx, this.goal);
    }
    return this.getGoal();
  }

  create(
    contract: GoalContract,
    options: { maxIterations: number; tokenBudget?: number },
    ctx: ExtensionContext,
    behavior: GoalCreationBehavior = {},
  ): GoalState {
    this.setContext(ctx);
    if (behavior.abortCurrentRun !== false && !ctx.isIdle()) ctx.abort();
    this.invalidateRuntime();
    const state = createGoalState(contract, {
      maxIterations: options.maxIterations,
      ...(options.tokenBudget === undefined ? {} : { tokenBudget: options.tokenBudget }),
      now: this.now(),
    });
    this.setAndPersist("created", state);
    return cloneGoalState(state);
  }

  clear(ctx: ExtensionContext): void {
    this.setContext(ctx);
    if (!ctx.isIdle()) ctx.abort();
    this.invalidateRuntime();
    const previous = this.goal;
    this.goal = null;
    const snapshot = createSnapshot("cleared", null, previous ? `Cleared ${previous.goalId}` : "No active goal", this.now());
    this.pi.appendEntry(GOAL_STATE_ENTRY, snapshot);
    this.pi.appendEntry(GOAL_TRANSITION_ENTRY, transitionDisplay(snapshot));
    updateGoalUi(ctx, null);
  }

  pause(ctx: ExtensionContext, reason = "Paused by user"): void {
    this.setContext(ctx);
    if (!this.goal || this.goal.status === "complete") return;
    if (!ctx.isIdle()) ctx.abort();
    this.transition("paused", reason, "paused");
  }

  async resume(ctx: ExtensionContext): Promise<boolean> {
    this.setContext(ctx);
    if (!this.goal || this.goal.status === "complete") return false;
    this.invalidateRuntime();
    const state = cloneGoalState(this.goal);
    state.status = "active";
    delete state.statusReason;
    state.noProgressIterations = 0;
    delete state.blocker;
    state.updatedAt = this.now();
    this.setAndPersist("resumed", state);
    return this.scheduleInitial(ctx);
  }

  async scheduleInitial(ctx: ExtensionContext): Promise<boolean> {
    this.setContext(ctx);
    const goal = this.goal;
    if (!goal || goal.status !== "active") return false;
    const identity = { goalId: goal.goalId, revision: goal.revision, generation: this.runtime.activeGeneration };
    const model = ctx.model;
    if (!model) {
      this.pauseForSchedulingFailure(ctx, "Cannot start goal work because no model is selected");
      return false;
    }

    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      const hasHeaders = auth.ok && auth.headers !== undefined && Object.keys(auth.headers).length > 0;
      const hasEnv = auth.ok && auth.env !== undefined && Object.keys(auth.env).length > 0;
      const configured = ctx.modelRegistry.hasConfiguredAuth(model);
      if (!this.isCurrent(identity.goalId, identity.revision, identity.generation)) return false;
      if (!auth.ok) {
        this.pauseForSchedulingFailure(ctx, `Cannot start goal work: ${auth.error}`);
        return false;
      }
      if (!auth.apiKey && !hasHeaders && !hasEnv && !configured) {
        this.pauseForSchedulingFailure(ctx, `Cannot start goal work: no authentication for ${model.provider}/${model.id}`);
        return false;
      }
    } catch (error) {
      if (!this.isCurrent(identity.goalId, identity.revision, identity.generation)) return false;
      this.pauseForSchedulingFailure(
        ctx,
        `Cannot start goal work: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }

    if (!this.isCurrent(identity.goalId, identity.revision, identity.generation)) return false;
    return this.scheduler.scheduleInitial(ctx);
  }

  updateContract(contract: GoalContract, ctx: ExtensionContext): void {
    this.setContext(ctx);
    if (!this.goal) throw new Error("No goal exists on the current branch");
    this.invalidateRuntime();
    const state = cloneGoalState(this.goal);
    state.contract = structuredClone(contract);
    state.revision += 1;
    state.updatedAt = this.now();
    state.noProgressIterations = 0;
    delete state.lastProgressFingerprint;
    delete state.lastResponseFingerprint;
    delete state.lastNormalizedResponse;
    this.setAndPersist("updated", state, "Goal contract edited");
  }

  updateBudget(maxIterations: number, ctx: ExtensionContext): void {
    this.setContext(ctx);
    if (!this.goal) throw new Error("No goal exists on the current branch");
    this.invalidateRuntime();
    const state = cloneGoalState(this.goal);
    state.maxIterations = maxIterations;
    state.revision += 1;
    state.updatedAt = this.now();
    if (state.iterationCount >= maxIterations && state.status === "active") {
      state.status = "budget_limited";
      state.statusReason = `Iteration budget reached (${state.iterationCount}/${maxIterations})`;
    } else if (state.status === "budget_limited" && maxIterations > state.iterationCount) {
      state.status = "paused";
      state.statusReason = "Budget increased; run /goal resume to continue";
    }
    this.setAndPersist("updated", state, `Iteration budget set to ${maxIterations}`);
  }

  updateJudge(judge: GoalState["judge"], ctx: ExtensionContext): void {
    this.setContext(ctx);
    if (!this.goal) throw new Error("No goal exists on the current branch");
    this.invalidateRuntime();
    const state = cloneGoalState(this.goal);
    state.judge = judge;
    state.revision += 1;
    state.updatedAt = this.now();
    this.setAndPersist(
      "updated",
      state,
      `Judge set to ${judge.mode === "same" ? "same" : `${judge.provider}/${judge.model}`}`,
    );
  }

  setEvaluating(evaluating: boolean): void {
    this.runtime.evaluatorRunning = evaluating;
    if (this.context) updateGoalUi(this.context, this.goal, evaluating);
  }

  setVerification(results: GoalState["lastVerification"]): void {
    if (!this.goal) return;
    const state = cloneGoalState(this.goal);
    state.lastVerification = results ? structuredClone(results) : [];
    state.updatedAt = this.now();
    this.setAndPersist("verifying", state, undefined, false);
  }

  setVerdict(verdict: NonNullable<GoalState["lastVerdict"]>, event: GoalSnapshotEvent): void {
    if (!this.goal) return;
    const state = cloneGoalState(this.goal);
    state.lastVerdict = structuredClone(verdict);
    state.updatedAt = this.now();
    this.setAndPersist(event, state, verdict.reason);
  }

  complete(reason: string): void {
    this.transition("complete", reason, "complete");
  }

  evaluatorError(reason: string): void {
    this.transition("evaluator_error", reason, "evaluator_error");
  }

  recordBlocker(
    reason: string,
    attempts: string[],
    requiredUserAction: string | undefined,
  ): { blocked: boolean; consecutiveIterations: number } {
    if (!this.goal || this.goal.status !== "active") return { blocked: false, consecutiveIterations: 0 };
    const fingerprint = createHash("sha256")
      .update(`${reason.trim().toLowerCase()}\n${requiredUserAction?.trim().toLowerCase() ?? ""}`)
      .digest("hex")
      .slice(0, 24);
    if (this.runtime.blockerClaimedThisRun && this.runtime.blockerFingerprintThisRun === fingerprint) {
      return {
        blocked: false,
        consecutiveIterations: this.goal.blocker?.fingerprint === fingerprint ? this.goal.blocker.consecutiveIterations : 1,
      };
    }
    const consecutiveIterations =
      this.goal.blocker?.fingerprint === fingerprint ? this.goal.blocker.consecutiveIterations + 1 : 1;
    const state = cloneGoalState(this.goal);
    state.blocker = {
      fingerprint,
      consecutiveIterations,
      reason,
      ...(requiredUserAction ? { requiredUserAction } : {}),
    };
    state.updatedAt = this.now();
    this.runtime.blockerClaimedThisRun = true;
    this.runtime.blockerFingerprintThisRun = fingerprint;
    this.setAndPersist("updated", state, `Blocker claimed after ${attempts.length} attempt(s)`, false);
    if (requiredUserAction || consecutiveIterations >= 3) {
      this.transition(
        "blocked",
        requiredUserAction ? `${reason} — user action required: ${requiredUserAction}` : reason,
        "blocked",
      );
      return { blocked: true, consecutiveIterations };
    }
    return { blocked: false, consecutiveIterations };
  }

  transition(
    status: Exclude<GoalStatus, "active">,
    reason: string,
    event?: GoalSnapshotEvent,
  ): void {
    if (!this.goal) return;
    this.invalidateRuntime();
    const state = cloneGoalState(this.goal);
    state.status = status;
    state.statusReason = reason;
    state.updatedAt = this.now();
    const transitionEvent =
      event ??
      (status === "budget_limited"
        ? "budget_limited"
        : status === "evaluator_error"
          ? "evaluator_error"
          : status === "blocked"
            ? "blocked"
            : status === "complete"
              ? "complete"
              : "paused");
    this.setAndPersist(transitionEvent, state, reason);
    if (["blocked", "complete", "budget_limited", "evaluator_error"].includes(status) && this.context) {
      const message = formatTerminalTransition(state);
      if (this.context.hasUI) {
        const level = status === "complete" ? "info" : status === "evaluator_error" ? "error" : "warning";
        this.context.ui.notify(message, level);
      } else {
        this.report(this.context, message);
      }
    }
  }

  report(ctx: ExtensionContext, message = formatGoalReport(this.goal)): void {
    this.setContext(ctx);
    if (ctx.hasUI) {
      ctx.ui.notify(message, "info");
    } else if (ctx.mode === "json") {
      process.stdout.write(`${JSON.stringify({ type: REPORT_MESSAGE, message })}\n`);
    } else {
      process.stdout.write(`${message}\n`);
    }
  }

  shutdown(ctx: ExtensionContext): void {
    this.setContext(ctx);
    this.runtime.shuttingDown = true;
    this.invalidateRuntime();
    updateGoalUi(ctx, null);
  }

  private finalizeIteration(state: GoalState): GoalState {
    const updated = cloneGoalState(state);
    const progress = calculateProgress(updated, this.runtime);
    updated.iterationCount += 1;
    updated.cumulativeInputTokens += this.runtime.runInputTokens;
    updated.cumulativeOutputTokens += this.runtime.runOutputTokens;
    updated.noProgressIterations = progress.noProgressIterations;
    updated.lastProgressFingerprint = progress.fingerprint;
    updated.lastResponseFingerprint = progress.responseFingerprint;
    updated.lastNormalizedResponse = progress.normalizedResponse;
    if (!progress.materiallySame && !this.runtime.blockerClaimedThisRun) delete updated.blocker;
    updated.updatedAt = this.now();
    return updated;
  }

  private pauseForSchedulingFailure(ctx: ExtensionContext, reason: string): void {
    this.transition("paused", reason, "paused");
    if (ctx.hasUI) ctx.ui.notify(reason, "error");
    else this.report(ctx, reason);
  }

  private invalidateRuntime(abortEvaluator = true): void {
    this.runtime.activeGeneration += 1;
    this.scheduler.cancelScheduled();
    if (abortEvaluator) this.runtime.evaluatorController?.abort(new Error("Goal state changed"));
    this.runtime.evaluatorController = undefined;
    this.runtime.evaluatorRunning = false;
  }

  private setAndPersist(
    event: GoalSnapshotEvent,
    state: GoalState,
    reason?: string,
    displayTransition = true,
  ): void {
    this.goal = cloneGoalState(state);
    const snapshot = createSnapshot(event, this.goal, reason, this.now());
    this.pi.appendEntry(GOAL_STATE_ENTRY, snapshot);
    if (displayTransition) this.pi.appendEntry(GOAL_TRANSITION_ENTRY, transitionDisplay(snapshot));
    if (this.context) updateGoalUi(this.context, this.goal);
  }
}
