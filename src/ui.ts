import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import type { GoalTransitionDisplay } from "./persistence.js";
import type { GoalState } from "./state.js";

export const UI_KEY = "pi-let.goal";
export const CONTINUATION_MESSAGE = "pi-let.goal.continue.v1";
export const REPORT_MESSAGE = "pi-let.goal.report.v1";

function shortObjective(objective: string, max = 80): string {
  return objective.length <= max ? objective : `${objective.slice(0, max - 1)}…`;
}

export function statusText(goal: GoalState, evaluating = false): string {
  if (evaluating) return "Goal: evaluating completion";
  const base = `Goal: ${goal.status}`;
  if (goal.status === "active") return `${base} · turn ${goal.iterationCount}/${goal.maxIterations}`;
  if (goal.status === "blocked" && goal.statusReason) return `${base} · ${shortObjective(goal.statusReason, 50)}`;
  return base;
}

export function updateGoalUi(ctx: ExtensionContext, goal: GoalState | null, evaluating = false): void {
  if (!ctx.hasUI) return;
  if (!goal) {
    ctx.ui.setStatus(UI_KEY, undefined);
    ctx.ui.setWidget(UI_KEY, undefined);
    return;
  }
  ctx.ui.setStatus(UI_KEY, statusText(goal, evaluating));
  const remaining = goal.lastVerdict?.unmetCriteria.length ?? goal.contract.criteria.length;
  ctx.ui.setWidget(UI_KEY, [
    `Goal · ${shortObjective(goal.contract.objective)} · ${remaining} ${remaining === 1 ? "criterion" : "criteria"} pending`,
  ]);
}

export function formatGoalReport(goal: GoalState | null): string {
  if (!goal) return "No goal exists on the current branch.";
  const lines = [
    `Goal: ${goal.status}`,
    `Objective: ${goal.contract.objective}`,
    `Iterations: ${goal.iterationCount}/${goal.maxIterations}`,
    `Tokens: ${goal.cumulativeInputTokens + goal.cumulativeOutputTokens}${
      goal.tokenBudget === undefined ? "" : `/${goal.tokenBudget}`
    }`,
    `Judge: ${goal.judge.mode === "same" ? "same model (fresh context)" : `${goal.judge.provider}/${goal.judge.model}`}`,
    `Criteria: ${goal.contract.criteria.length}`,
    `Verifiers: ${goal.contract.verification.length}`,
  ];
  if (goal.statusReason) lines.push(`Reason: ${goal.statusReason}`);
  if (goal.lastVerdict) {
    lines.push(`Latest judge: ${goal.lastVerdict.decision} — ${goal.lastVerdict.reason}`);
    if (goal.lastVerdict.unmetCriteria.length) {
      lines.push("Unmet criteria:", ...goal.lastVerdict.unmetCriteria.map((criterion) => `- ${criterion}`));
    }
  }
  if (goal.lastVerification?.length) {
    lines.push(
      "Latest verification:",
      ...goal.lastVerification.map(
        (result) =>
          `- ${[result.executable, ...result.args].join(" ")}: ${result.passed ? "passed" : "failed"} (exit ${
            result.exitCode ?? "none"
          }${result.timedOut ? ", timed out" : ""})`,
      ),
    );
  }
  return lines.join("\n");
}

export function formatTerminalTransition(goal: GoalState): string {
  const lines = [`Goal ${goal.status}: ${goal.statusReason ?? "state changed"}`, `Objective: ${goal.contract.objective}`];
  if (goal.lastVerdict?.unmetCriteria.length) {
    lines.push("Remaining:", ...goal.lastVerdict.unmetCriteria.map((criterion) => `- ${criterion}`));
  }
  const failed = goal.lastVerification?.filter((result) => !result.passed) ?? [];
  if (failed.length) {
    lines.push(
      "Latest evidence:",
      ...failed.map((result) => `- ${[result.executable, ...result.args].join(" ")}: exit ${result.exitCode ?? "none"}`),
    );
  }
  if (goal.status === "budget_limited") {
    lines.push("Increase the total budget and resume with:", `/goal budget ${Math.max(goal.maxIterations + 20, goal.iterationCount + 20)}`, "/goal resume");
  } else if (goal.status === "evaluator_error") {
    lines.push("Fix the evaluator/verifier configuration, then run /goal resume.");
  }
  return lines.join("\n");
}

export function registerRenderers(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<{ goalId?: string; revision?: number; generation?: number }>(
    CONTINUATION_MESSAGE,
    (message, { expanded }, theme) => {
      const content = typeof message.content === "string" ? message.content : "Goal continuation";
      const text = expanded ? content : "Autonomous goal continuation";
      return new Text(theme.fg("dim", text), 0, 0);
    },
  );

  pi.registerMessageRenderer(REPORT_MESSAGE, (message, _options, theme) => {
    const content = typeof message.content === "string" ? message.content : "Goal status";
    const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg("customMessageText", content), 0, 0));
    return box;
  });

  pi.registerEntryRenderer<GoalTransitionDisplay>("pi-let.goal.transition.v1", (entry, { expanded }, theme) => {
    const data = entry.data;
    if (!data) return new Text(theme.fg("dim", "Goal state changed"), 0, 0);
    const color = data.status === "complete" ? "success" : data.status === "evaluator_error" ? "error" : "accent";
    let text = theme.fg(color, `Goal ${data.event.replaceAll("_", " ")}`);
    if (data.objective) text += theme.fg("muted", ` · ${shortObjective(data.objective)}`);
    if (expanded) {
      if (data.reason) text += `\n${theme.fg("warning", data.reason)}`;
      text += `\n${theme.fg("dim", new Date(data.timestamp).toLocaleString())}`;
    }
    return new Text(text, 0, 0);
  });
}
