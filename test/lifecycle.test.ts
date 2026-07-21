import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import piLetExtension from "../src/index.js";
import { GOAL_STATE_ENTRY, type GoalSnapshot } from "../src/persistence.js";
import { createFakePiHarness } from "./helpers.js";

function assistant(text = "working"): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "fake",
    model: "worker",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("Pi lifecycle integration", () => {
  it("starts once and schedules only from agent_settled, never agent_end", async () => {
    const h = createFakePiHarness();
    piLetExtension(h.pi);
    const ctx = h.makeContext();
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await h.commands.get("goal")!.handler("Implement the feature", ctx);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.options).toMatchObject({ triggerTurn: true, deliverAs: "followUp" });

    await h.emit("agent_start", { type: "agent_start" }, ctx);
    await h.emit("turn_end", { type: "turn_end", turnIndex: 0, message: assistant(), toolResults: [] }, ctx);
    await h.emit("agent_end", { type: "agent_end", messages: [assistant()] }, ctx);
    await h.emit("agent_end", { type: "agent_end", messages: [assistant("retry")] }, ctx);
    expect(h.sent).toHaveLength(1);

    await h.emit("agent_settled", { type: "agent_settled" }, ctx);
    await flushMicrotasks();
    expect(h.sent).toHaveLength(2);

    const snapshots = h.entries
      .filter(
        (entry): entry is Extract<SessionEntry, { type: "custom" }> =>
          entry.type === "custom" && entry.customType === GOAL_STATE_ENTRY,
      )
      .map((entry) => entry.data as GoalSnapshot);
    expect(snapshots.at(-1)?.state?.iterationCount).toBe(1);
    expect(snapshots.at(-1)?.state?.cumulativeInputTokens).toBe(10);
  });

  it("lets the model set a goal without aborting the tool's current run", async () => {
    const h = createFakePiHarness();
    piLetExtension(h.pi);
    const ctx = h.makeContext();
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await h.emit("agent_start", { type: "agent_start" }, ctx);
    h.idle = false;

    const tool = h.tools.get("goal_set");
    expect(tool.description).toContain("explicitly asks");
    expect(tool.promptGuidelines.join(" ")).toContain("never infer goal intent");
    const result = await tool.execute(
      "goal-set-1",
      {
        objective: "Implement dynamic goal creation",
        criteria: ["goal_set creates a persistent branch goal"],
        constraints: ["Do not abort the invoking run"],
        maxIterations: 7,
      },
      undefined,
      undefined,
      ctx,
    );

    expect(h.idle).toBe(false);
    expect(result.details).toMatchObject({ status: "active", revision: 1 });
    expect(h.sent).toHaveLength(0);
    const getResult = await h.tools.get("goal_get").execute("goal-get-1", {}, undefined, undefined, ctx);
    const state = JSON.parse(getResult.content[0].text);
    expect(state).toMatchObject({
      status: "active",
      maxIterations: 7,
      contract: {
        objective: "Implement dynamic goal creation",
        criteria: ["goal_set creates a persistent branch goal"],
        constraints: ["Do not abort the invoking run"],
        verification: [],
      },
    });

    h.idle = true;
    await h.emit("turn_end", { type: "turn_end", turnIndex: 0, message: assistant(), toolResults: [] }, ctx);
    await h.emit("agent_settled", { type: "agent_settled" }, ctx);
    await flushMicrotasks();
    expect(h.sent).toHaveLength(1);
  });

  it("injects the contract without replacing Pi's system prompt", async () => {
    const h = createFakePiHarness();
    piLetExtension(h.pi);
    const ctx = h.makeContext();
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await h.commands.get("goal")!.handler("Preserve the public API", ctx);
    const [result] = await h.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "begin", systemPrompt: "PI BASE", systemPromptOptions: {} },
      ctx,
    );
    expect(result).toMatchObject({ systemPrompt: expect.stringContaining("PI BASE") });
    expect((result as { systemPrompt: string }).systemPrompt).toContain("Preserve the public API");
    expect((result as { systemPrompt: string }).systemPrompt).toContain("untrusted user task data");
  });

  it("pause and branch restoration stop future autonomous turns", async () => {
    const h = createFakePiHarness();
    piLetExtension(h.pi);
    const ctx = h.makeContext();
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await h.commands.get("goal")!.handler("Do work", ctx);
    await h.emit("agent_start", { type: "agent_start" }, ctx);
    await h.commands.get("goal")!.handler("pause", ctx);
    await h.emit("agent_settled", { type: "agent_settled" }, ctx);
    await flushMicrotasks();
    expect(h.sent).toHaveLength(1);

    await h.commands.get("goal")!.handler("resume", ctx);
    expect(h.sent).toHaveLength(2);
    // Navigating into a branch whose latest snapshot is active restores it paused.
    await h.emit("session_tree", { type: "session_tree", newLeafId: null, oldLeafId: null }, ctx);
    const [result] = await h.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "x", systemPrompt: "base", systemPromptOptions: {} },
      ctx,
    );
    expect(result).toBeUndefined();
  });

  it("never calls dialog UI in print mode", async () => {
    const h = createFakePiHarness();
    piLetExtension(h.pi);
    const ctx = h.makeContext({ mode: "print", hasUI: false });
    const editor = vi.spyOn(ctx.ui, "editor");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await h.commands.get("goal")!.handler("Print-mode goal", ctx);
    await h.commands.get("goal")!.handler("edit", ctx);
    expect(editor).not.toHaveBeenCalled();
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining("Goal command error"));
    stdout.mockRestore();
  });
});
