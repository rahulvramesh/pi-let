import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { GoalManager } from "../src/goal-manager.js";
import { submitCompletionCandidate } from "../src/tools.js";
import { createFakePiHarness } from "./helpers.js";

function response(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "fake",
    model: "judge",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function setup(withVerifier = false) {
  const h = createFakePiHarness();
  const model = { provider: "fake", id: "judge", api: "openai-completions" } as Model<any>;
  const ctx = h.makeContext();
  (ctx as any).model = model;
  (ctx as any).modelRegistry = {
    find: () => model,
    getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "secret" }),
  };
  const manager = new GoalManager(h.pi, { queue: (callback) => callback() });
  manager.create(
    {
      objective: "ship",
      criteria: ["tests pass"],
      constraints: ["do not weaken tests"],
      verification: withVerifier
        ? [{ executable: "npm", args: ["test"], timeoutMs: 1_000, expectedExitCodes: [0] }]
        : [],
    },
    { maxIterations: 20 },
    ctx,
  );
  return { h, ctx, manager };
}

const candidate = {
  summary: "Implemented and tested",
  evidence: [{ criterion: "tests pass", source: "npm test", result: "exit 0" }],
};

describe("completion candidate authority separation", () => {
  it("completes only after judge approval", async () => {
    const { h, ctx, manager } = setup();
    const completeFn = (async () =>
      response('{"decision":"complete","reason":"evidence is sufficient","unmetCriteria":[],"nextInstruction":null}')) as typeof complete;
    const result = await submitCompletionCandidate(h.pi, manager, candidate, undefined, ctx, { completeFn });
    expect(result.terminate).toBe(true);
    expect(manager.getGoal()?.status).toBe("complete");
    expect(manager.getGoal()?.lastVerdict?.decision).toBe("complete");
  });

  it("keeps working after a judge rejection", async () => {
    const { h, ctx, manager } = setup();
    const completeFn = (async () =>
      response(
        '{"decision":"continue","reason":"compatibility is unproven","unmetCriteria":["public API compatibility"],"nextInstruction":"compare exported schemas"}',
      )) as typeof complete;
    const result = await submitCompletionCandidate(h.pi, manager, candidate, undefined, ctx, { completeFn });
    expect(result.terminate).toBeUndefined();
    expect(manager.getGoal()?.status).toBe("active");
    expect(result.content).toContain("public API compatibility");
  });

  it("fails closed on malformed judge output", async () => {
    const { h, ctx, manager } = setup();
    const completeFn = (async () => response("not-json")) as typeof complete;
    const result = await submitCompletionCandidate(h.pi, manager, candidate, undefined, ctx, { completeFn });
    expect(result.terminate).toBe(true);
    expect(manager.getGoal()?.status).toBe("evaluator_error");
    expect(manager.getGoal()?.status).not.toBe("complete");
  });

  it("does not call the judge when an approved verifier fails", async () => {
    const { h, ctx, manager } = setup(true);
    const exec = vi.fn(async () => ({ stdout: "", stderr: "tests failed", code: 1, killed: false }));
    (h.pi as unknown as { exec: ExtensionAPI["exec"] }).exec = exec as ExtensionAPI["exec"];
    const completeFn = vi.fn(async () =>
      response('{"decision":"complete","reason":"ok","unmetCriteria":[],"nextInstruction":null}')) as unknown as typeof complete;
    const result = await submitCompletionCandidate(h.pi, manager, candidate, undefined, ctx, { completeFn });
    expect(completeFn).not.toHaveBeenCalled();
    expect(result.details.verificationPassed).toBe(false);
    expect(manager.getGoal()?.status).toBe("active");
  });
});
