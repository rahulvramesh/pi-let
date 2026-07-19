export interface VerificationStep {
  executable: string;
  args: string[];
  cwd?: string;
  timeoutMs: number;
  expectedExitCodes: number[];
}

export interface GoalContract {
  objective: string;
  criteria: string[];
  constraints: string[];
  verification: VerificationStep[];
}

export interface ParsedGoalCreation {
  contract: GoalContract;
  maxIterations: number;
  tokenBudget?: number;
}

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "fish", "cmd", "cmd.exe", "powershell", "pwsh"]);

const SHELL_OPERATORS = new Set([
  "&&",
  "||",
  ";",
  "|",
  "&",
  ">",
  ">>",
  "<",
  "<<",
  "2>",
  "2>>",
  "$(",
  "`",
]);

export function tokenizeShellLike(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaping = false;
  let started = false;

  for (const character of input) {
    if (escaping) {
      current += character;
      escaping = false;
      started = true;
      continue;
    }

    if (character === "\\" && quote !== "'") {
      escaping = true;
      started = true;
      continue;
    }

    if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
      started = true;
      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
      started = true;
      continue;
    }

    if (/\s/.test(character)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }

    current += character;
    started = true;
  }

  if (escaping) throw new Error("Trailing escape in command arguments");
  if (quote) throw new Error(`Unclosed ${quote} quote in command arguments`);
  if (started) tokens.push(current);
  return tokens;
}

function parsePositiveInteger(value: string | undefined, label: string, maximum: number): number {
  if (!value || !/^\d+$/.test(value)) throw new Error(`${label} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${label} must be between 1 and ${maximum}`);
  }
  return parsed;
}

function rejectShellInterpreter(executable: string, args: string[]): void {
  const basename = executable.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase() ?? executable.toLowerCase();
  const control = args[0]?.toLowerCase();
  if (SHELL_INTERPRETERS.has(basename) && ["-c", "-command", "/c"].includes(control ?? "")) {
    throw new Error("Shell interpreter command strings are not allowed in verification steps");
  }
}

export function parseVerificationCommand(command: string, timeoutMs = 120_000): VerificationStep {
  const parts = tokenizeShellLike(command);
  const executable = parts.shift();
  if (!executable) throw new Error("Verification command cannot be empty");
  if (/\s|[;&|<>`$(){}\n\r\0]/.test(executable)) {
    throw new Error(`Unsafe verification executable: ${executable}`);
  }
  const operator = parts.find((part) => SHELL_OPERATORS.has(part));
  if (operator) {
    throw new Error(`Shell operator ${operator} is not allowed in verification commands`);
  }
  if (parts.some((part) => part.includes("\0"))) throw new Error("NUL bytes are not allowed in verifier arguments");
  rejectShellInterpreter(executable, parts);

  return {
    executable,
    args: parts,
    timeoutMs,
    expectedExitCodes: [0],
  };
}

export function validateVerificationStep(value: unknown): VerificationStep {
  if (!value || typeof value !== "object") throw new Error("Each verification step must be an object");
  const input = value as Partial<VerificationStep>;
  if (typeof input.executable !== "string" || !input.executable.trim()) {
    throw new Error("Verification executable is required");
  }
  if (/\s|[;&|<>`$(){}\n\r\0]/.test(input.executable)) {
    throw new Error(`Unsafe verification executable: ${input.executable}`);
  }
  if (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("Verification args must be an array of strings without NUL bytes");
  }
  if (input.args.some((arg) => SHELL_OPERATORS.has(arg))) {
    throw new Error("Shell operators are not allowed in verification args");
  }
  rejectShellInterpreter(input.executable, input.args);
  if (input.cwd !== undefined) {
    if (typeof input.cwd !== "string" || !input.cwd.trim()) throw new Error("Verification cwd must be a string");
    if (input.cwd.includes("\0")) throw new Error("Verification cwd cannot contain NUL bytes");
  }
  const timeoutMs = input.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30 * 60_000) {
    throw new Error("Verification timeoutMs must be between 100 and 1800000");
  }
  const expectedExitCodes = input.expectedExitCodes ?? [0];
  if (
    !Array.isArray(expectedExitCodes) ||
    expectedExitCodes.length === 0 ||
    expectedExitCodes.some((code) => !Number.isSafeInteger(code) || code < 0 || code > 255)
  ) {
    throw new Error("expectedExitCodes must contain exit codes between 0 and 255");
  }
  return {
    executable: input.executable,
    args: [...input.args],
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    timeoutMs,
    expectedExitCodes: [...new Set(expectedExitCodes)],
  };
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  return value.map((item) => (item as string).trim());
}

export function validateGoalContract(value: unknown): GoalContract {
  if (!value || typeof value !== "object") throw new Error("Goal contract must be an object");
  const input = value as Partial<GoalContract>;
  if (typeof input.objective !== "string" || !input.objective.trim()) throw new Error("Goal objective is required");
  const objective = input.objective.trim();
  const criteria = input.criteria === undefined ? [objective] : stringList(input.criteria, "criteria");
  if (criteria.length === 0) throw new Error("At least one completion criterion is required");
  const constraints = input.constraints === undefined ? [] : stringList(input.constraints, "constraints");
  if (!Array.isArray(input.verification ?? [])) throw new Error("verification must be an array");
  const verification = (input.verification ?? []).map(validateVerificationStep);
  return { objective, criteria, constraints, verification };
}

export function parseGoalCreation(args: string): ParsedGoalCreation {
  const tokens = tokenizeShellLike(args);
  let maxIterations = 20;
  let tokenBudget: number | undefined;
  let verifierTimeout = 120_000;
  const criteria: string[] = [];
  const constraints: string[] = [];
  const verification: VerificationStep[] = [];
  const objective: string[] = [];
  let parsingOptions = true;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (parsingOptions && token === "--") {
      parsingOptions = false;
      continue;
    }
    if (!parsingOptions || !token.startsWith("--")) {
      objective.push(token);
      continue;
    }

    const next = () => {
      const value = tokens[index + 1];
      if (value === undefined) throw new Error(`${token} requires a value`);
      index += 1;
      return value;
    };

    switch (token) {
      case "--turns":
      case "--budget":
        maxIterations = parsePositiveInteger(next(), token, 10_000);
        break;
      case "--tokens":
        tokenBudget = parsePositiveInteger(next(), token, 1_000_000_000);
        break;
      case "--timeout":
        verifierTimeout = parsePositiveInteger(next(), token, 30 * 60_000);
        if (verifierTimeout < 100) throw new Error("--timeout must be at least 100ms");
        break;
      case "--criterion":
        criteria.push(next());
        break;
      case "--constraint":
        constraints.push(next());
        break;
      case "--verify":
        verification.push(parseVerificationCommand(next(), verifierTimeout));
        break;
      case "--verify-cwd": {
        const step = verification.at(-1);
        if (!step) throw new Error("--verify-cwd must follow --verify");
        step.cwd = next();
        break;
      }
      case "--verify-exit": {
        const step = verification.at(-1);
        if (!step) throw new Error("--verify-exit must follow --verify");
        const raw = next();
        const codes = raw.split(",").map((value) => Number(value));
        if (
          codes.length === 0 ||
          codes.some((code, codeIndex) =>
            !/^\d+$/.test(raw.split(",")[codeIndex] ?? "") ||
            !Number.isSafeInteger(code) ||
            code < 0 ||
            code > 255
          )
        ) {
          throw new Error("--verify-exit values must be integers between 0 and 255");
        }
        step.expectedExitCodes = [...new Set(codes)];
        break;
      }
      default:
        throw new Error(`Unknown /goal option: ${token}`);
    }
  }

  const objectiveText = objective.join(" ").trim();
  if (!objectiveText) throw new Error("Usage: /goal [options] <objective>");
  return {
    contract: validateGoalContract({
      objective: objectiveText,
      criteria: criteria.length ? criteria : [objectiveText],
      constraints,
      verification,
    }),
    maxIterations,
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
  };
}


export function contractToEditableJson(contract: GoalContract): string {
  return JSON.stringify(contract, null, 2);
}
