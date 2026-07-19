import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { runVerification, truncateVerifierOutput } from "../src/verifier.js";

const step = {
  executable: "npm",
  args: ["test"],
  timeoutMs: 1_000,
  expectedExitCodes: [0],
};

describe("approved verifier execution", () => {
  it("passes executable and arguments directly to pi.exec", async () => {
    const exec = vi.fn(async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }));
    const results = await runVerification({ exec } as Pick<ExtensionAPI, "exec">, [step], process.cwd(), true);
    expect(exec).toHaveBeenCalledWith(
      "npm",
      ["test"],
      expect.objectContaining({ cwd: process.cwd(), timeout: 1_000 }),
    );
    expect(results[0]).toMatchObject({ passed: true, exitCode: 0, stdout: "ok" });
  });

  it("fails closed for unexpected exit codes", async () => {
    const exec = vi.fn(async () => ({ stdout: "", stderr: "failed", code: 1, killed: false }));
    const results = await runVerification({ exec } as Pick<ExtensionAPI, "exec">, [step], process.cwd(), true);
    expect(results[0]?.passed).toBe(false);
  });

  it("requires project trust", async () => {
    const exec = vi.fn();
    await expect(
      runVerification({ exec } as unknown as Pick<ExtensionAPI, "exec">, [step], process.cwd(), false),
    ).rejects.toThrow(/trust/);
    expect(exec).not.toHaveBeenCalled();
  });

  it("truncates large output with metadata", () => {
    const result = truncateVerifierOutput(`${"x".repeat(60_000)}\nlast`);
    expect(result.truncated).toBe(true);
    expect(result.originalBytes).toBeGreaterThan(50 * 1024);
    expect(result.content).toContain("last");
  });
});
