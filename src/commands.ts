import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseGoalCreation, validateGoalContract, contractToEditableJson } from "./contract.js";
import type { GoalManager } from "./goal-manager.js";
import { formatGoalReport } from "./ui.js";

function parseBudget(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error("Budget must be a positive integer");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10_000) {
    throw new Error("Budget must be between 1 and 10000 turns");
  }
  return parsed;
}

function commandError(manager: GoalManager, ctx: Parameters<typeof manager.report>[0], error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (ctx.hasUI) ctx.ui.notify(message, "error");
  else manager.report(ctx, `Goal command error: ${message}`);
}

export function registerGoalCommand(pi: ExtensionAPI, manager: GoalManager): void {
  pi.registerCommand("goal", {
    description: "Create or manage a persistent autonomous goal",
    getArgumentCompletions(prefix) {
      const options = ["status", "edit", "pause", "resume", "clear", "budget ", "judge same", "judge "];
      const matches = options.filter((option) => option.startsWith(prefix)).map((value) => ({ value, label: value }));
      return matches.length ? matches : null;
    },
    handler: async (rawArgs, ctx) => {
      manager.setContext(ctx);
      const args = rawArgs.trim();
      try {
        if (!args || args === "status") {
          const goal = manager.getGoal();
          manager.report(ctx, formatGoalReport(goal));
          return;
        }

        if (args === "pause") {
          if (!manager.getGoal()) throw new Error("No goal exists on the current branch");
          manager.pause(ctx);
          manager.report(ctx, "Goal paused. Use /goal resume to continue.");
          return;
        }

        if (args === "resume") {
          const goal = manager.getGoal();
          if (!goal) throw new Error("No goal exists on the current branch");
          if (goal.status === "complete") throw new Error("A completed goal cannot be resumed; create a replacement goal instead");
          await manager.resume(ctx);
          return;
        }

        if (args === "clear") {
          manager.clear(ctx);
          manager.report(ctx, "Goal cleared on the current branch.");
          return;
        }

        if (args === "edit") {
          const goal = manager.getGoal();
          if (!goal) throw new Error("No goal exists on the current branch");
          if (!ctx.hasUI) throw new Error("/goal edit requires TUI or RPC UI support");
          const edited = await ctx.ui.editor("Edit pi-let goal contract (JSON)", contractToEditableJson(goal.contract));
          if (edited === undefined) return;
          const contract = validateGoalContract(JSON.parse(edited));
          const wasActive = goal.status === "active";
          manager.updateContract(contract, ctx);
          if (wasActive) await manager.scheduleInitial(ctx);
          manager.report(ctx, "Goal contract updated.");
          return;
        }

        if (args.startsWith("budget ")) {
          const budget = parseBudget(args.slice("budget ".length).trim());
          const wasActive = manager.getGoal()?.status === "active";
          manager.updateBudget(budget, ctx);
          if (wasActive && manager.getGoal()?.status === "active") await manager.scheduleInitial(ctx);
          manager.report(ctx, `Goal iteration budget set to ${budget}.`);
          return;
        }

        if (args.startsWith("judge ")) {
          const selection = args.slice("judge ".length).trim();
          if (!selection) throw new Error("Usage: /goal judge same OR /goal judge <provider>/<model>");
          const wasActive = manager.getGoal()?.status === "active";
          if (selection === "same") {
            manager.updateJudge({ mode: "same" }, ctx);
          } else {
            const slash = selection.indexOf("/");
            if (slash < 1 || slash === selection.length - 1) {
              throw new Error("Judge model must use <provider>/<model> format");
            }
            manager.updateJudge(
              { mode: "model", provider: selection.slice(0, slash), model: selection.slice(slash + 1) },
              ctx,
            );
          }
          if (wasActive) await manager.scheduleInitial(ctx);
          manager.report(ctx, `Goal judge set to ${selection}.`);
          return;
        }

        const creation = parseGoalCreation(args);
        manager.create(
          creation.contract,
          {
            maxIterations: creation.maxIterations,
            ...(creation.tokenBudget === undefined ? {} : { tokenBudget: creation.tokenBudget }),
          },
          ctx,
        );
        await manager.scheduleInitial(ctx);
      } catch (error) {
        commandError(manager, ctx, error);
      }
    },
  });
}
