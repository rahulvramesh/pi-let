import { createHash } from "node:crypto";
import type { GoalState, RuntimeState } from "./state.js";

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, stableValue(nested)]),
  );
}

export function toolSignature(toolName: string, args: unknown): string {
  return hash(`${toolName}:${JSON.stringify(stableValue(args))}`);
}

export function normalizeResponse(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b\d+(?:\.\d+)?\b/g, "#")
    .replace(/[^a-z0-9_./#-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function similarity(left: string, right: string): number {
  if (left === right) return 1;
  const leftWords = new Set(left.split(" ").filter(Boolean));
  const rightWords = new Set(right.split(" ").filter(Boolean));
  if (!leftWords.size || !rightWords.size) return 0;
  let intersection = 0;
  for (const word of leftWords) if (rightWords.has(word)) intersection += 1;
  return intersection / (leftWords.size + rightWords.size - intersection);
}

export interface ProgressUpdate {
  fingerprint: string;
  responseFingerprint: string;
  normalizedResponse: string;
  noProgressIterations: number;
  materiallySame: boolean;
}

export function calculateProgress(state: GoalState, runtime: RuntimeState): ProgressUpdate {
  const response = normalizeResponse(runtime.runResponseText);
  const responseFingerprint = hash(response);
  const evidenceFingerprint = hash(
    JSON.stringify({
      tools: [...runtime.runToolSignatures].sort(),
      verifier: state.lastVerification?.map((result) => ({
        executable: result.executable,
        exitCode: result.exitCode,
        passed: result.passed,
      })),
      verdict: state.lastVerdict
        ? {
            decision: state.lastVerdict.decision,
            unmetCriteria: state.lastVerdict.unmetCriteria,
          }
        : undefined,
    }),
  );
  const currentCombined = hash(`${evidenceFingerprint}:${responseFingerprint}`);
  const exactSame = state.lastProgressFingerprint === currentCombined;
  const nearSameResponse = state.lastNormalizedResponse
    ? similarity(state.lastNormalizedResponse, response) >= 0.9
    : false;
  const sameEvidence = state.lastProgressFingerprint
    ? state.lastProgressFingerprint === hash(`${evidenceFingerprint}:${state.lastResponseFingerprint ?? ""}`)
    : false;
  const materiallySame = exactSame || (sameEvidence && nearSameResponse);
  return {
    fingerprint: currentCombined,
    responseFingerprint,
    normalizedResponse: response.slice(0, 8_000),
    noProgressIterations: materiallySame ? state.noProgressIterations + 1 : 0,
    materiallySame,
  };
}
