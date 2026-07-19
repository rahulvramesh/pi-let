import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { VerificationStep } from "./contract.js";
import type { VerificationResult } from "./state.js";

const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_OUTPUT_LINES = 2_000;

interface TruncatedOutput {
  content: string;
  truncated: boolean;
  originalBytes: number;
  originalLines: number;
}

export function truncateVerifierOutput(output: string): TruncatedOutput {
  const originalBytes = Buffer.byteLength(output);
  const lines = output.split("\n");
  const originalLines = lines.length;
  let selected = lines;
  let truncated = false;
  if (selected.length > MAX_OUTPUT_LINES) {
    selected = selected.slice(-MAX_OUTPUT_LINES);
    truncated = true;
  }
  let content = selected.join("\n");
  if (Buffer.byteLength(content) > MAX_OUTPUT_BYTES) {
    const buffer = Buffer.from(content);
    content = buffer.subarray(buffer.length - MAX_OUTPUT_BYTES).toString("utf8");
    truncated = true;
  }
  if (truncated) {
    content = `[output truncated; kept tail up to ${MAX_OUTPUT_LINES} lines/${MAX_OUTPUT_BYTES} bytes]\n${content}`;
  }
  return { content, truncated, originalBytes, originalLines };
}

async function safeWorkingDirectory(projectRoot: string, configured?: string): Promise<string> {
  if (configured && isAbsolute(configured)) throw new Error("Verifier cwd must be relative to the project root");
  const root = await realpath(projectRoot);
  const candidate = await realpath(resolve(root, configured ?? "."));
  const fromRoot = relative(root, candidate);
  if (fromRoot === ".." || fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(fromRoot)) {
    throw new Error(`Verifier cwd escapes the project root: ${configured}`);
  }
  return candidate;
}

function combinedSignal(signal: AbortSignal | undefined, timeoutSignal: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export async function runVerificationStep(
  pi: Pick<ExtensionAPI, "exec">,
  step: VerificationStep,
  projectRoot: string,
  signal?: AbortSignal,
): Promise<VerificationResult> {
  const cwd = await safeWorkingDirectory(projectRoot, step.cwd);
  const timeoutController = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    timeoutController.abort(new Error("Verifier timed out"));
  }, step.timeoutMs);
  const startedAt = Date.now();

  try {
    const execution = await pi.exec(step.executable, step.args, {
      cwd,
      timeout: step.timeoutMs,
      signal: combinedSignal(signal, timeoutController.signal),
    });
    const stdout = truncateVerifierOutput(execution.stdout);
    const stderr = truncateVerifierOutput(execution.stderr);
    const passed = !execution.killed && step.expectedExitCodes.includes(execution.code);
    return {
      executable: step.executable,
      args: [...step.args],
      cwd,
      expectedExitCodes: [...step.expectedExitCodes],
      exitCode: execution.code,
      stdout: stdout.content,
      stderr: stderr.content,
      killed: execution.killed,
      timedOut,
      durationMs: Date.now() - startedAt,
      passed,
      truncation: {
        stdout: stdout.truncated,
        stderr: stderr.truncated,
        stdoutOriginalBytes: stdout.originalBytes,
        stderrOriginalBytes: stderr.originalBytes,
        stdoutOriginalLines: stdout.originalLines,
        stderrOriginalLines: stderr.originalLines,
      },
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function runVerification(
  pi: Pick<ExtensionAPI, "exec">,
  steps: VerificationStep[],
  projectRoot: string,
  trusted: boolean,
  signal?: AbortSignal,
): Promise<VerificationResult[]> {
  if (!steps.length) return [];
  if (!trusted) throw new Error("Project trust is required before running configured verification commands");
  const results: VerificationResult[] = [];
  for (const step of steps) {
    if (signal?.aborted) throw signal.reason ?? new Error("Verification aborted");
    results.push(await runVerificationStep(pi, step, projectRoot, signal));
  }
  return results;
}

export function verificationFailureVerdict(results: VerificationResult[]): {
  decision: "continue";
  reason: string;
  unmetCriteria: string[];
  nextInstruction: string;
} {
  const failed = results.filter((result) => !result.passed);
  const descriptions = failed.map((result) => {
    const command = [result.executable, ...result.args].join(" ");
    const outcome = result.timedOut ? "timed out" : `exited ${result.exitCode ?? "without a code"}`;
    return `${command}: ${outcome}; expected ${result.expectedExitCodes.join(" or ")}`;
  });
  return {
    decision: "continue",
    reason: `Configured verification failed: ${descriptions.join("; ")}`,
    unmetCriteria: descriptions,
    nextInstruction: "Fix the failing checks, rerun relevant diagnostics, then submit a new completion candidate.",
  };
}
