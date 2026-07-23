import { randomUUID } from "node:crypto";
import type { GoalContract } from "./contract.js";

export type GoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "complete"
  | "archived"
  | "budget_limited"
  | "evaluator_error";

export type VerdictDecision = "complete" | "continue" | "blocked";

export interface GoalVerdict {
  decision: VerdictDecision;
  reason: string;
  unmetCriteria: string[];
  nextInstruction?: string;
  evaluatedAt: number;
  model?: string;
}

export interface VerificationResult {
  executable: string;
  args: string[];
  cwd: string;
  expectedExitCodes: number[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  killed: boolean;
  timedOut: boolean;
  durationMs: number;
  passed: boolean;
  truncation: {
    stdout: boolean;
    stderr: boolean;
    stdoutOriginalBytes: number;
    stderrOriginalBytes: number;
    stdoutOriginalLines: number;
    stderrOriginalLines: number;
  };
}

export interface GoalState {
  schemaVersion: 1;
  goalId: string;
  revision: number;
  contract: GoalContract;
  status: GoalStatus;
  statusReason?: string;
  iterationCount: number;
  /** @deprecated Retained only to read older snapshots; never enforced. */
  maxIterations?: number;
  maxNoProgressIterations: number;
  noProgressIterations: number;
  lastProgressFingerprint?: string;
  lastResponseFingerprint?: string;
  lastNormalizedResponse?: string;
  cumulativeInputTokens: number;
  cumulativeOutputTokens: number;
  /** @deprecated Retained only to read older snapshots; never enforced. */
  tokenBudget?: number;
  judge: { mode: "same" } | { mode: "model"; provider: string; model: string };
  createdAt: number;
  updatedAt: number;
  lastVerdict?: GoalVerdict;
  lastVerification?: VerificationResult[];
  blocker?: {
    fingerprint: string;
    consecutiveIterations: number;
    reason: string;
    requiredUserAction?: string;
  };
}

export interface RuntimeState {
  continuationScheduled: boolean;
  continuationWatchdog: ReturnType<typeof setTimeout> | undefined;
  evaluatorRunning: boolean;
  evaluatorController: AbortController | undefined;
  activeGeneration: number;
  shuttingDown: boolean;
  runToolSignatures: string[];
  runToolResults: Array<{ toolName: string; isError: boolean; output: string }>;
  runResponseText: string;
  runInputTokens: number;
  runOutputTokens: number;
  blockerClaimedThisRun: boolean;
  blockerFingerprintThisRun: string | undefined;
}

export function createRuntimeState(): RuntimeState {
  return {
    continuationScheduled: false,
    continuationWatchdog: undefined,
    evaluatorRunning: false,
    evaluatorController: undefined,
    activeGeneration: 1,
    shuttingDown: false,
    runToolSignatures: [],
    runToolResults: [],
    runResponseText: "",
    runInputTokens: 0,
    runOutputTokens: 0,
    blockerClaimedThisRun: false,
    blockerFingerprintThisRun: undefined,
  };
}

export function resetRunState(runtime: RuntimeState): void {
  runtime.continuationScheduled = false;
  runtime.runToolSignatures = [];
  runtime.runToolResults = [];
  runtime.runResponseText = "";
  runtime.runInputTokens = 0;
  runtime.runOutputTokens = 0;
  runtime.blockerClaimedThisRun = false;
  runtime.blockerFingerprintThisRun = undefined;
}

export interface CreateGoalOptions {
  maxIterations?: number;
  tokenBudget?: number;
  now?: number;
  goalId?: string;
}

export function createGoalState(contract: GoalContract, options: CreateGoalOptions = {}): GoalState {
  const now = options.now ?? Date.now();
  return {
    schemaVersion: 1,
    goalId: options.goalId ?? randomUUID(),
    revision: 1,
    contract: structuredClone(contract),
    status: "active",
    iterationCount: 0,
    maxNoProgressIterations: 3,
    noProgressIterations: 0,
    cumulativeInputTokens: 0,
    cumulativeOutputTokens: 0,
    // Do not write legacy budget fields for new goals. They remain accepted
    // in CreateGoalOptions only to avoid breaking older callers.
    ...(options.maxIterations === undefined ? {} : { maxIterations: options.maxIterations }),
    ...(options.tokenBudget === undefined ? {} : { tokenBudget: options.tokenBudget }),
    judge: { mode: "same" },
    createdAt: now,
    updatedAt: now,
  };
}

export function totalGoalTokens(state: GoalState): number {
  return state.cumulativeInputTokens + state.cumulativeOutputTokens;
}

export function isTerminalStatus(status: GoalStatus): boolean {
  return status !== "active";
}

export function cloneGoalState(state: GoalState): GoalState {
  return structuredClone(state);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function isGoalState(value: unknown): value is GoalState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<GoalState>;
  const statuses: GoalStatus[] = ["active", "paused", "blocked", "complete", "archived", "budget_limited", "evaluator_error"];
  if (
    state.schemaVersion !== 1 ||
    typeof state.goalId !== "string" ||
    !state.goalId ||
    !Number.isSafeInteger(state.revision) ||
    (state.revision ?? 0) < 1 ||
    !state.contract ||
    typeof state.contract.objective !== "string" ||
    !isStringArray(state.contract.criteria) ||
    !isStringArray(state.contract.constraints) ||
    !Array.isArray(state.contract.verification) ||
    !statuses.includes(state.status as GoalStatus) ||
    !Number.isSafeInteger(state.iterationCount) ||
    (state.iterationCount ?? -1) < 0 ||
    (state.maxIterations !== undefined &&
      (!Number.isSafeInteger(state.maxIterations) || state.maxIterations < 1)) ||
    !Number.isSafeInteger(state.maxNoProgressIterations) ||
    (state.maxNoProgressIterations ?? 0) < 1 ||
    !Number.isSafeInteger(state.noProgressIterations) ||
    (state.noProgressIterations ?? -1) < 0 ||
    !Number.isSafeInteger(state.cumulativeInputTokens) ||
    (state.cumulativeInputTokens ?? -1) < 0 ||
    !Number.isSafeInteger(state.cumulativeOutputTokens) ||
    (state.cumulativeOutputTokens ?? -1) < 0 ||
    (state.tokenBudget !== undefined && (!Number.isSafeInteger(state.tokenBudget) || state.tokenBudget < 1)) ||
    !Number.isFinite(state.createdAt) ||
    (state.createdAt ?? -1) < 0 ||
    !Number.isFinite(state.updatedAt) ||
    (state.updatedAt ?? -1) < 0
  ) {
    return false;
  }
  if (!state.judge || (state.judge.mode !== "same" && state.judge.mode !== "model")) return false;
  if (
    state.judge.mode === "model" &&
    (typeof state.judge.provider !== "string" || !state.judge.provider || typeof state.judge.model !== "string" || !state.judge.model)
  ) {
    return false;
  }
  if (state.statusReason !== undefined && typeof state.statusReason !== "string") return false;
  return true;
}
