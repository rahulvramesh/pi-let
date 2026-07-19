import type { ExtensionAPI, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { registerGoalCommand } from "./commands.js";
import { GoalManager } from "./goal-manager.js";
import { toolSignature } from "./progress.js";
import { buildGoalInstructions } from "./prompt.js";
import { resetRunState } from "./state.js";
import { registerGoalTools } from "./tools.js";
import { CONTINUATION_MESSAGE, registerRenderers, updateGoalUi } from "./ui.js";

function messageText(message: TurnEndEvent["message"]): string {
  if (message.role !== "assistant") return "";
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function resultText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        Boolean(block) && typeof block === "object" && block.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .slice(0, 4_000);
}

export default function piLetExtension(pi: ExtensionAPI): void {
  const manager = new GoalManager(pi);
  registerRenderers(pi);
  registerGoalCommand(pi, manager);
  registerGoalTools(pi, manager);

  let collisionWarningShown = false;
  const restore = (ctx: Parameters<typeof manager.restore>[1]) => {
    manager.restore(ctx.sessionManager.getBranch(), ctx);
    if (!collisionWarningShown) {
      const goalCommands = pi
        .getCommands()
        .filter((command) => command.source === "extension" && /^goal(?::\d+)?$/.test(command.name));
      if (goalCommands.length > 1) {
        collisionWarningShown = true;
        const warning = `pi-let detected ${goalCommands.length} /goal commands. Pi assigned numeric suffixes; verify which /goal command belongs to pi-let.`;
        if (ctx.hasUI) ctx.ui.notify(warning, "warning");
        else process.stderr.write(`${warning}\n`);
      }
    }
  };

  pi.on("session_start", async (_event, ctx) => restore(ctx));
  pi.on("session_tree", async (_event, ctx) => restore(ctx));

  pi.on("before_agent_start", async (event, ctx) => {
    manager.setContext(ctx);
    const goal = manager.getGoal();
    if (!goal || goal.status !== "active") return;
    return { systemPrompt: `${event.systemPrompt}\n\n${buildGoalInstructions(goal)}` };
  });

  pi.on("context", async (event, ctx) => {
    manager.setContext(ctx);
    const goal = manager.getMutableGoal();
    let latestCurrentContinuation = -1;
    let sawContinuation = false;
    for (let index = 0; index < event.messages.length; index += 1) {
      const message = event.messages[index];
      if (message?.role !== "custom" || message.customType !== CONTINUATION_MESSAGE) continue;
      sawContinuation = true;
      const details = message.details as { goalId?: unknown; revision?: unknown; generation?: unknown } | undefined;
      if (
        goal?.status === "active" &&
        details?.goalId === goal.goalId &&
        details.revision === goal.revision &&
        details.generation === manager.runtime.activeGeneration
      ) {
        latestCurrentContinuation = index;
      }
    }
    if (!sawContinuation) return;
    return {
      messages: event.messages.filter((message, index) => {
        if (message.role !== "custom" || message.customType !== CONTINUATION_MESSAGE) return true;
        return index === latestCurrentContinuation;
      }),
    };
  });

  pi.on("agent_start", async (_event, ctx) => {
    manager.setContext(ctx);
    manager.scheduler.onAgentStarted();
    resetRunState(manager.runtime);
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    manager.setContext(ctx);
    if (manager.getMutableGoal()?.status !== "active") return;
    manager.runtime.runToolSignatures.push(toolSignature(event.toolName, event.args));
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    manager.setContext(ctx);
    if (manager.getMutableGoal()?.status !== "active" || event.toolName.startsWith("goal_")) return;
    manager.runtime.runToolResults.push({
      toolName: event.toolName,
      isError: event.isError,
      output: resultText(event.result),
    });
    if (manager.runtime.runToolResults.length > 12) manager.runtime.runToolResults.shift();
  });

  pi.on("turn_end", async (event, ctx) => {
    manager.setContext(ctx);
    if (manager.getMutableGoal()?.status !== "active" || event.message.role !== "assistant") return;
    manager.runtime.runResponseText = messageText(event.message);
    manager.runtime.runInputTokens += event.message.usage.input + event.message.usage.cacheRead + event.message.usage.cacheWrite;
    manager.runtime.runOutputTokens += event.message.usage.output;
  });

  // Deliberately no agent_end scheduler. Only fully settled runs may continue.
  pi.on("agent_settled", async (_event, ctx) => {
    manager.setContext(ctx);
    manager.scheduler.onAgentSettled(ctx);
  });

  pi.on("session_compact", async (_event, ctx) => {
    manager.setContext(ctx);
    updateGoalUi(ctx, manager.getGoal(), manager.runtime.evaluatorRunning);
  });

  pi.on("session_shutdown", async (_event, ctx) => manager.shutdown(ctx));
}

export { GoalManager } from "./goal-manager.js";
export * from "./contract.js";
export * from "./judge.js";
export * from "./persistence.js";
export * from "./progress.js";
export * from "./scheduler.js";
export * from "./state.js";
export * from "./verifier.js";
