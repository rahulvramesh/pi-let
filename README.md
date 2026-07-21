# pi-let

`pi-let` adds persistent, autonomous `/goal` execution to the [Pi coding agent](https://pi.dev). It combines branch-scoped goal state, an explicit completion-candidate tool, approved deterministic checks, and an independent fresh-context judge.

## Documentation

Detailed documentation is available in [`docs/`](docs/README.md): [getting started](docs/getting-started.md), [contracts and commands](docs/contracts-and-commands.md), [architecture](docs/architecture.md), [completion and verification](docs/completion-and-verification.md), [reference](docs/reference.md), and [operations/security](docs/operations-and-security.md).

## Safety properties

- Continuations are scheduled only from `agent_settled`, never `agent_end`.
- At most one hidden follow-up is queued for each settled active run.
- Retries, compaction retries, queued input, pause, clear, replacement, and stale callbacks cannot duplicate the loop.
- A worker cannot directly mark its own goal complete. It must call `goal_complete` and pass the configured checks and judge.
- Judge/auth/network/schema failures stop in `evaluator_error`; they never become success.
- Goal snapshots are reconstructed from `sessionManager.getBranch()`, not all session entries.
- Restored active goals are paused by default and require `/goal resume`.
- Verification commands are immutable user-approved executable/argument definitions. They are not shell strings at execution time.

## Install

Try the local checkout:

```bash
pi -e /absolute/path/to/pi-let
```

Install it as a local Pi package:

```bash
pi install /absolute/path/to/pi-let
```

Or add it to project settings:

```bash
pi install -l /absolute/path/to/pi-let
```

The project must be trusted before Pi loads project-local extensions or `pi-let` runs configured verification commands.

## Commands

```text
/goal <objective>                 replace the branch goal and start one worker turn
/goal                             show status
/goal status                      show status
/goal edit                        edit the contract as JSON (TUI/RPC UI only)
/goal pause                       stop autonomous continuation
/goal resume                      reactivate and start one worker turn
/goal clear                       append a clear tombstone on this branch
/goal budget <turns>              set the total settled-iteration limit
/goal judge same                  use the active model in a fresh judge context
/goal judge <provider>/<model>    use another configured model
```

A plain objective is also its initial completion criterion; the worker cannot silently weaken it.

When a user explicitly says to set, create, or save something as a goal (for example, “set this as goal”), the LLM can call `goal_set` instead of requiring a slash command. Ordinary task requests must not be inferred as goal requests.

### Non-interactive creation

```bash
pi -p "/goal --turns 20 \
  --criterion 'All authentication tests pass' \
  --constraint 'Do not change the public API' \
  --verify 'npm test -- test/auth' \
  --verify 'npm run lint' \
  Migrate authentication to TokenV2"
```

Creation options:

```text
--turns N                settled worker-run budget (default 20)
--tokens N               cumulative worker input/output token budget
--criterion TEXT         repeatable completion criterion
--constraint TEXT        repeatable constraint
--verify COMMAND         repeatable user-approved verifier
--timeout MS             timeout applied to following verifiers
--verify-cwd PATH        project-relative cwd for the preceding verifier
--verify-exit 0,1        accepted exit codes for the preceding verifier
--                       stop option parsing
```

Quotes are parsed only to split the `/goal` arguments. At execution, verifiers use `pi.exec(executable, args)` directly without a shell. Shell operators and `sh -c`/equivalent command strings are rejected. For a negative search such as “no references remain,” approve exit code 1 explicitly:

```text
/goal --verify 'rg LegacyToken src/auth' --verify-exit 1 Remove LegacyToken from src/auth
```

## Editable contract

`/goal edit` opens JSON in dialog-capable modes. Example:

```json
{
  "objective": "Migrate src/auth from LegacyToken to TokenV2",
  "criteria": [
    "All authentication tests pass",
    "No LegacyToken references remain in src/auth",
    "Public request and response schemas are unchanged"
  ],
  "constraints": [
    "Do not modify files outside src/auth and test/auth",
    "Do not weaken or delete tests"
  ],
  "verification": [
    {
      "executable": "npm",
      "args": ["test", "--", "test/auth"],
      "timeoutMs": 120000,
      "expectedExitCodes": [0]
    },
    {
      "executable": "rg",
      "args": ["LegacyToken", "src/auth"],
      "timeoutMs": 30000,
      "expectedExitCodes": [1]
    }
  ]
}
```

Verifier `cwd` is optional and must resolve inside the project root. Symlink escapes and absolute paths are rejected.

## Worker tools

### `goal_set`

Creates or replaces the branch goal only in response to explicit goal-setting language in the user's current message. It accepts an objective, optional completion criteria and constraints, a settled-iteration limit, and an optional token budget. Omitted criteria default to the objective.

`goal_set` deliberately cannot configure verification commands: model-generated commands are not user-approved verifiers. Add approved verifiers with `/goal` creation options or `/goal edit`.

The invoking model run is not aborted. It becomes the first active goal run, and normal `agent_settled` scheduling continues autonomous work.

### `goal_get`

Returns the active contract, state, limits, verification results, and latest verdict.

### `goal_complete`

Submits:

```json
{
  "summary": "Implemented TokenV2 and migrated auth callers.",
  "evidence": [
    {
      "criterion": "All authentication tests pass",
      "source": "npm test -- test/auth",
      "result": "Exit 0; 42 tests passed"
    }
  ]
}
```

The execution path is:

1. Revalidate goal id, revision, and runtime generation.
2. Run only contract-approved verifiers.
3. Stop and return exact failures if a verifier fails.
4. Invoke the configured model with a fresh context containing only the contract, candidate evidence, verifier output, and recent relevant tool results.
5. Strictly validate its JSON verdict.
6. Complete, continue with exact gaps, block, or fail closed.

The default judge is the current model in a separate context. A separately configured provider/model is preferred when available.

### `goal_blocked`

Requires a concrete reason and attempted workarounds. A blocker with an explicit required user action pauses immediately. Other blocker fingerprints must recur for three iterations before becoming authoritative.

## State and lifecycle

Snapshots use the custom entry type:

```text
pi-let.goal.state.v1
```

They do not enter model context. Significant state changes use a separate expandable transition entry. Hidden continuation messages use:

```text
pi-let.goal.continue.v1
```

`session_start` and `session_tree` reconstruct only the current parent-linked branch. Compaction does not copy goal state into summaries; `before_agent_start` injects the current contract again on every active turn.

Lifecycle behavior:

| Event | Behavior |
| --- | --- |
| `session_start` | restore branch state; convert restored `active` to `paused` |
| `session_tree` | restore selected branch state; convert restored `active` to `paused` |
| `before_agent_start` | append goal protocol to Pi's existing system prompt |
| `agent_start` | clear the continuation latch and per-run progress signals |
| `turn_end` | account worker tokens and final response progress |
| `agent_settled` | count the iteration and queue at most one continuation |
| `session_compact` | refresh UI only |
| `session_shutdown` | invalidate generations, abort evaluation, and clear UI |

## Limits and failure states

Default limits are 20 settled runs and three materially repeated cycles. Progress uses tool/evidence fingerprints, verifier changes, verdict changes, and normalized response similarity.

Terminal/non-active states:

- `paused` — explicit user pause or safe restoration
- `blocked` — confirmed external blocker or repeated no-progress loop
- `complete` — checks passed and judge approved
- `budget_limited` — turn or token budget reached
- `evaluator_error` — verifier execution, auth, network, cancellation, malformed output, or judge failure

Increase a total turn limit beyond the current iteration count, then resume:

```text
/goal budget 40
/goal resume
```

## Print and JSON modes

`/goal <objective>` never requires an interview or dialog. `/goal edit` is the only UI-dependent command. Status reports are plain text in print mode and a JSONL event in JSON mode:

```json
{"type":"pi-let.goal.report.v1","message":"..."}
```

## Development

```bash
npm install
npm run check
npm test
npm pack --dry-run
```

The deterministic suite covers contract security, branch restoration, scheduling, pending-message priority, stale generations, budgets, no-progress handling, verifier failure, strict judge parsing, completion authority, lifecycle prompt injection, pause, tree restoration, and non-interactive behavior. Live provider calls are not used by tests.

## Security notes

Pi extensions run with the user's system permissions. Review this package before installation. `pi-let` does not execute model-invented verification commands, but the normal Pi worker still has whatever tools and permissions the user enabled. Verification stdout/stderr is tail-truncated to 50 KiB or 2,000 lines per stream with explicit truncation metadata before being sent to the judge.
