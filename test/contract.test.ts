import { describe, expect, it } from "vitest";
import {
  parseGoalCreation,
  parseVerificationCommand,
  tokenizeShellLike,
  validateGoalContract,
} from "../src/contract.js";

describe("goal contract parsing", () => {
  it("parses a non-interactive goal with approved verifiers", () => {
    const parsed = parseGoalCreation(
      `--turns 25 --tokens 50000 --criterion "tests pass" --constraint "do not change API" --verify "npm test -- auth" --verify-exit 0 --verify-cwd test "Migrate auth safely"`,
    );
    expect(parsed.maxIterations).toBe(25);
    expect(parsed.tokenBudget).toBe(50_000);
    expect(parsed.contract).toEqual({
      objective: "Migrate auth safely",
      criteria: ["tests pass"],
      constraints: ["do not change API"],
      verification: [
        {
          executable: "npm",
          args: ["test", "--", "auth"],
          cwd: "test",
          timeoutMs: 120_000,
          expectedExitCodes: [0],
        },
      ],
    });
  });

  it("uses the plain objective as the initial criterion", () => {
    const parsed = parseGoalCreation("Fix the flaky test");
    expect(parsed.contract.criteria).toEqual(["Fix the flaky test"]);
  });

  it("supports an expected non-zero verifier exit", () => {
    const parsed = parseGoalCreation(`--verify "rg LegacyToken src/auth" --verify-exit 1 "Remove legacy token"`);
    expect(parsed.contract.verification[0]?.expectedExitCodes).toEqual([1]);
  });

  it("tokenizes quotes without invoking a shell", () => {
    expect(tokenizeShellLike(`npm test -- "a b" 'c d'`)).toEqual(["npm", "test", "--", "a b", "c d"]);
  });

  it("rejects shell operators in verifiers", () => {
    expect(() => parseVerificationCommand("npm test && rm -rf .")).toThrow(/Shell operator/);
    expect(() => parseVerificationCommand("sh -c 'npm test'")).toThrow(/Shell interpreter/);
    expect(() => parseVerificationCommand("$(malicious)")).toThrow(/Unsafe/);
  });

  it("validates edited executable/argument contracts", () => {
    expect(() =>
      validateGoalContract({
        objective: "x",
        criteria: ["x"],
        constraints: [],
        verification: [{ executable: "npm;rm", args: [], timeoutMs: 1000, expectedExitCodes: [0] }],
      }),
    ).toThrow(/Unsafe/);
  });
});
