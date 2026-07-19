import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { evaluateCompletion, parseJudgeVerdict } from "../src/judge.js";

function assistant(text: string): AssistantMessage {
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
    timestamp: 1,
  };
}

const model = {
  provider: "fake",
  id: "judge",
  api: "openai-completions",
} as Model<any>;

const registry = {
  find: vi.fn(() => model),
  getApiKeyAndHeaders: vi.fn(async () => ({ ok: true as const, apiKey: "secret" })),
} as unknown as ExtensionContext["modelRegistry"];

const input = {
  contract: { objective: "ship", criteria: ["tests pass"], constraints: [], verification: [] },
  candidate: {
    summary: "done",
    evidence: [{ criterion: "tests pass", source: "npm test", result: "exit 0" }],
  },
  verification: [],
};

describe("independent judge", () => {
  it("strictly validates verdict JSON", () => {
    expect(parseJudgeVerdict('{"decision":"complete","reason":"ok","unmetCriteria":[],"nextInstruction":null}')).toEqual({
      decision: "complete",
      reason: "ok",
      unmetCriteria: [],
    });
    expect(() => parseJudgeVerdict("```json\n{}\n```")) .toThrow(/malformed JSON/);
    expect(() => parseJudgeVerdict('{"decision":"continue","reason":"x","unmetCriteria":[]}')).toThrow(
      /identify at least one/,
    );
    expect(() => parseJudgeVerdict('{"decision":"yes","reason":"x","unmetCriteria":[]}')).toThrow(/decision/);
  });

  it("uses one fresh evidence-only context", async () => {
    const calls: unknown[] = [];
    const completeFn = (async (_model, context) => {
      calls.push(context);
      return assistant('{"decision":"complete","reason":"all checks pass","unmetCriteria":[],"nextInstruction":null}');
    }) as typeof complete;
    const verdict = await evaluateCompletion(input, { mode: "same" }, { model, modelRegistry: registry }, {
      completeFn,
      now: 10,
    });
    expect(verdict).toMatchObject({ decision: "complete", model: "fake/judge", evaluatedAt: 10 });
    expect(calls).toHaveLength(1);
    const context = calls[0] as { messages: unknown[]; systemPrompt: string };
    expect(context.messages).toHaveLength(1);
    expect(context.systemPrompt).toMatch(/independent completion auditor/);
  });

  it("fails on malformed model output", async () => {
    const completeFn = (async () => assistant("not json")) as typeof complete;
    await expect(
      evaluateCompletion(input, { mode: "same" }, { model, modelRegistry: registry }, { completeFn }),
    ).rejects.toThrow(/malformed JSON/);
  });
});
