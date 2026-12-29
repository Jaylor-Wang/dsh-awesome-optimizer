# Task A/B benchmark

```sh
npm run benchmark:tasks -- --repeats 3 --output task-ab.json
```

Each pair runs the same task through the official DSH agent loop with the optimizer off and on. Each run gets a fresh session and an isolated in-memory workspace. Both arms use the same standalone telemetry and tool set. Pair order alternates, and ambient custom prompts are disabled. Acceptance checks the exact answer or the resulting configuration and a follow-up read. Tasks cover lookup, edit and verification, recovery from a stale path, and repeated exploration.

The report records success, model stream attempts, adapter-normalized input and output tokens, first-token latency, wall-clock duration, and repeated failed tool calls. `repeatFailures` includes policy denials in the results returned to the model. `repeatExecutionFailures` counts repeated failures among calls that actually ran. Actual tool executions, policy denials, and convergence reminders each have their own counters. Token totals are null when any attempt lacks a usage event. The aggregate reports each metric's sample count and mean. Use `--output` with a new filename to keep the individual pairs.

The default scripted adapter exercises the loop and the acceptance checks offline. Its responses and usage are predetermined. Use live results to evaluate model behavior, token savings, and end-to-end latency.

To run with live inference, provide a trusted local ES module that exports `createAdapter({ provider, model })` and returns a DSH `LlmAdapter` instance for that provider. Configure credentials through the adapter. Each run uses a fresh instance and allows up to 24 model stream attempts.

```sh
npm run benchmark:tasks -- --adapter ./local-adapter.mjs --provider deepseek --model YOUR_MODEL --repeats 5 --output task-ab-live.json
```
