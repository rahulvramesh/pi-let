import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { validateGoalContract } from "./contract.js";
import type { GoalManager } from "./goal-manager.js";
import { evaluateCompletion, type CompletionEvidence, type JudgeRunOptions } from "./judge.js";
import type { GoalVerdict } from "./state.js";
import { runVerification, verificationFailureVerdict } from "./verifier.js";

const GoalSetParameters = Type.Object(
  {
    objective: Type.String({
      minLength: 1,
      maxLength: 8_000,
      description: "The persistent goal's objective",
    }),
    criteria: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 2_000 }), {
        minItems: 1,
        maxItems: 100,
        description: "Completion criteria; defaults to the objective",
      }),
    ),
    constraints: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 2_000 }), {
        maxItems: 100,
        description: "Mandatory constraints",
      }),
    ),
    maxIterations: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 10_000, description: "Settled worker-run limit; defaults to 20" }),
    ),
    tokenBudget: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 1_000_000_000, description: "Optional cumulative worker token limit" }),
    ),
  },
  { additionalProperties: false },
);

const GoalCompleteParameters = Type.Object(
  {
    summary: Type.String({ minLength: 1, maxLength: 8_000, description: "Concise summary of completed work" }),
    evidence: Type.Array(
      Type.Object(
        {
          criterion: Type.String({ minLength: 1, maxLength: 2_000 }),
          source: Type.String({ minLength: 1, maxLength: 2_000 }),
          result: Type.String({ minLength: 1, maxLength: 8_000 }),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 100 },
    ),
  },
  { additionalProperties: false },
);

const GoalBlockedParameters = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 4_000 }),
    attempts: Type.Array(Type.String({ minLength: 1, maxLength: 4_000 }), { minItems: 1, maxItems: 50 }),
    requiredUserAction: Type.Optional(Type.String({ minLength: 1, maxLength: 4_000 })),
  },
  { additionalProperties: false },
);

export interface GoalToolDetails {
  status: string;
  goalId?: string;
  revision?: number;
  verdict?: GoalVerdict;
  verificationPassed?: boolean;
  consecutiveBlockerIterations?: number;
}

export interface RegisterGoalToolsOptions {
  judgeOptions?: JudgeRunOptions;
}

function combineSignals(signal: AbortSignal | undefined, controller: AbortController): AbortSignal {
  return signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
}

function candidateStillCurrent(
  manager: GoalManager,
  identity: { goalId: string; revision: number; generation: number },
): boolean {
  return manager.isCurrent(identity.goalId, identity.revision, identity.generation);
}

export async function submitCompletionCandidate(
  pi: Pick<ExtensionAPI, "exec">,
  manager: GoalManager,
  candidate: CompletionEvidence,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  judgeOptions: JudgeRunOptions = {},
): Promise<{ content: string; details: GoalToolDetails; terminate?: boolean }> {
  manager.setContext(ctx);
  const goal = manager.getGoal();
  if (!goal || goal.status !== "active") {
    return { content: "No active goal can accept a completion candidate.", details: { status: goal?.status ?? "none" } };
  }
  const identity = {
    goalId: goal.goalId,
    revision: goal.revision,
    generation: manager.runtime.activeGeneration,
  };
  const evaluatorController = new AbortController();
  manager.runtime.evaluatorController = evaluatorController;
  manager.setEvaluating(true);
  const evaluatorSignal = combineSignals(signal, evaluatorController);

  try {
    const verification = await runVerification(
      pi,
      goal.contract.verification,
      ctx.cwd,
      ctx.isProjectTrusted(),
      evaluatorSignal,
    );
    if (!candidateStillCurrent(manager, identity)) {
      return {
        content: "Completion candidate was superseded by a goal state change.",
        details: { status: manager.getGoal()?.status ?? "none" },
        terminate: true,
      };
    }
    manager.setVerification(verification);

    if (verification.some((result) => !result.passed)) {
      const failed = verificationFailureVerdict(verification);
      const verdict: GoalVerdict = { ...failed, evaluatedAt: Date.now() };
      manager.setVerdict(verdict, "verifier_rejected");
      return {
        content: `${failed.reason}\n\n${failed.nextInstruction}`,
        details: { status: "active", verdict, verificationPassed: false },
      };
    }

    const verdict = await evaluateCompletion(
      {
        contract: goal.contract,
        candidate,
        verification,
        recentToolResults: manager.runtime.runToolResults,
      },
      goal.judge,
      ctx,
      { ...judgeOptions, signal: evaluatorSignal },
    );
    if (!candidateStillCurrent(manager, identity)) {
      return {
        content: "Judge result was ignored because the goal changed while evaluation was running.",
        details: { status: manager.getGoal()?.status ?? "none" },
        terminate: true,
      };
    }

    if (verdict.decision === "complete") {
      manager.setVerdict(verdict, "judge_approved");
      manager.complete(verdict.reason);
      return {
        content: `Goal completion approved: ${verdict.reason}`,
        details: { status: "complete", verdict, verificationPassed: true },
        terminate: true,
      };
    }

    if (verdict.decision === "blocked") {
      manager.setVerdict(verdict, "judge_rejected");
      manager.transition("blocked", verdict.reason, "blocked");
      return {
        content: `Completion audit identified a blocker: ${verdict.reason}`,
        details: { status: "blocked", verdict, verificationPassed: true },
        terminate: true,
      };
    }

    manager.setVerdict(verdict, "judge_rejected");
    const gaps = verdict.unmetCriteria.map((criterion) => `- ${criterion}`).join("\n");
    return {
      content: `Completion was not approved.\n\nUnmet criteria:\n${gaps}${
        verdict.nextInstruction ? `\n\nNext instruction: ${verdict.nextInstruction}` : ""
      }`,
      details: { status: "active", verdict, verificationPassed: true },
    };
  } catch (error) {
    if (!candidateStillCurrent(manager, identity)) {
      return {
        content: "Evaluation stopped because the goal changed.",
        details: { status: manager.getGoal()?.status ?? "none" },
        terminate: true,
      };
    }
    const reason = `Completion evaluator failed closed: ${error instanceof Error ? error.message : String(error)}`;
    manager.evaluatorError(reason);
    return {
      content: reason,
      details: { status: "evaluator_error", verificationPassed: false },
      terminate: true,
    };
  } finally {
    if (manager.runtime.evaluatorController === evaluatorController) {
      manager.runtime.evaluatorController = undefined;
      manager.setEvaluating(false);
    }
  }
}

export function registerGoalTools(
  pi: ExtensionAPI,
  manager: GoalManager,
  options: RegisterGoalToolsOptions = {},
): void {
  pi.registerTool({
    name: "goal_set",
    label: "Goal Set",
    description:
      "Create or replace the persistent pi-let goal only when the user's current message explicitly asks to set, create, or save something as a goal. Do not infer goal intent from an ordinary task request.",
    promptSnippet: "Set a persistent autonomous goal when the user explicitly requests goal creation",
    promptGuidelines: [
      "Call goal_set only when the user's current message explicitly asks to set, create, or save something as a persistent goal (for example, ‘set this as goal’); never infer goal intent from an ordinary task request.",
      "Do not call goal_set merely because a task is complex, multi-step, or phrased as an instruction.",
    ],
    parameters: GoalSetParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const contract = validateGoalContract({
        objective: params.objective,
        ...(params.criteria === undefined ? {} : { criteria: params.criteria }),
        ...(params.constraints === undefined ? {} : { constraints: params.constraints }),
        // Verification commands remain user-approved configuration and cannot be introduced by the model.
        verification: [],
      });
      const state = manager.create(
        contract,
        {
          maxIterations: params.maxIterations ?? 20,
          ...(params.tokenBudget === undefined ? {} : { tokenBudget: params.tokenBudget }),
        },
        ctx,
        { abortCurrentRun: false },
      );
      return {
        content: [
          {
            type: "text",
            text: `Persistent goal set and active: ${state.contract.objective}\nGoal id: ${state.goalId}\nCriteria: ${state.contract.criteria.length}; iteration budget: ${state.maxIterations}. Continue working toward it now; use goal_get for the full contract.`,
          },
        ],
        details: { status: state.status, goalId: state.goalId, revision: state.revision } satisfies GoalToolDetails,
      };
    },
    renderResult(result, _options, theme) {
      const details = result.details as GoalToolDetails | undefined;
      const text = result.content.find((block) => block.type === "text");
      return new Text(theme.fg("success", text?.type === "text" ? text.text : "Goal set"), 0, 0);
    },
  });

  pi.registerTool({
    name: "goal_get",
    label: "Goal Get",
    description: "Return the active pi-let goal contract, limits, status, and latest completion audit.",
    promptSnippet: "Inspect the current persistent goal contract and audit state",
    promptGuidelines: ["Use goal_get when the active pi-let goal, budget, or latest audit gaps are unclear."],
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      manager.setContext(ctx);
      const goal = manager.getGoal();
      return {
        content: [{ type: "text", text: goal ? JSON.stringify(goal, null, 2) : "No goal exists on this branch." }],
        details: { status: goal?.status ?? "none" } satisfies GoalToolDetails,
      };
    },
    renderResult(result, _options, theme) {
      const details = result.details as GoalToolDetails | undefined;
      return new Text(theme.fg("muted", `Goal: ${details?.status ?? "unknown"}`), 0, 0);
    },
  });

  pi.registerTool({
    name: "goal_complete",
    label: "Goal Complete Candidate",
    description:
      "Submit a completion candidate with criterion-by-criterion evidence. This does not directly complete the goal; approved deterministic verifiers and an independent judge decide.",
    promptSnippet: "Submit evidence for independent completion verification",
    promptGuidelines: [
      "Call goal_complete only after every active pi-let goal criterion and constraint has concrete evidence.",
      "Treat goal_complete rejection as authoritative and continue working on the exact returned gaps.",
    ],
    parameters: GoalCompleteParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      onUpdate?.({
        content: [{ type: "text", text: "Running approved verification and independent audit…" }],
        details: { status: "evaluating" },
      });
      const result = await submitCompletionCandidate(pi, manager, params, signal, ctx, options.judgeOptions);
      return {
        content: [{ type: "text", text: result.content }],
        details: result.details,
        ...(result.terminate === undefined ? {} : { terminate: result.terminate }),
      };
    },
    renderResult(result, _options, theme) {
      const details = result.details as GoalToolDetails | undefined;
      const color = details?.status === "complete" ? "success" : details?.status === "evaluator_error" ? "error" : "warning";
      const text = result.content.find((block) => block.type === "text");
      return new Text(theme.fg(color, text?.type === "text" ? text.text : details?.status ?? "Goal audit"), 0, 0);
    },
  });

  pi.registerTool({
    name: "goal_blocked",
    label: "Goal Blocked",
    description:
      "Report a concrete external blocker, attempted workarounds, and optional required user action. Vague difficulty is not accepted; repeated non-external blockers are debounced.",
    promptSnippet: "Report a concrete external dependency blocking the persistent goal",
    promptGuidelines: [
      "Use goal_blocked only for a concrete external dependency, not for uncertainty, difficulty, or an investigable failure.",
    ],
    parameters: GoalBlockedParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      manager.setContext(ctx);
      const result = manager.recordBlocker(params.reason, params.attempts, params.requiredUserAction);
      const content = result.blocked
        ? `Goal paused as blocked: ${params.reason}${
            params.requiredUserAction ? `\nRequired user action: ${params.requiredUserAction}` : ""
          }`
        : `Blocker recorded (${result.consecutiveIterations}/3). Continue investigating and try concrete workarounds.`;
      return {
        content: [{ type: "text", text: content }],
        details: {
          status: result.blocked ? "blocked" : "active",
          consecutiveBlockerIterations: result.consecutiveIterations,
        } satisfies GoalToolDetails,
        ...(result.blocked ? { terminate: true } : {}),
      };
    },
  });
}
