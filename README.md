# dsh-awesome-optimizer

English | [中文](README.zh.md)

[![npm version](https://img.shields.io/npm/v/dsh-awesome-optimizer.svg?color=blue)](https://www.npmjs.com/package/dsh-awesome-optimizer)
[![license](https://img.shields.io/github/license/Jaylor-Wang/dsh-awesome-optimizer.svg)](LICENSE)
[![GitHub release](https://img.shields.io/github/v/release/Jaylor-Wang/dsh-awesome-optimizer.svg)](https://github.com/Jaylor-Wang/dsh-awesome-optimizer/releases)
[![Tests](https://img.shields.io/badge/tests-100%20passed-brightgreen.svg)](test/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict%20Types-blue.svg)](src/)

Runtime guards, prompt customization, native read and edit assistance, convergence reminders and cache diagnostics for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). **No custom tools, registry patches, tool dispatch, approval handling or compaction hooks.**

## Migrating from 4.9 (breaking changes)

This describes the source tree, not necessarily the latest npm release. Update profile settings, imports and references in global and workspace `SYSTEM.md` files before upgrading.

| Removed subpath | Replacement | Remove these options |
| --- | --- | --- |
| `/composite-tools` | Replace `find_and_read` with `grep` and targeted `read`; replace `edit_batch` with `apply_patch` or individual `edit` calls | `compositeTools` |
| `/recovery` | No payload storage or replay via `retry_failed_write`. Check the file state and correct arguments before retrying `write` | `recoverFailedWrites`, `runtimePolicy.recoveryAttemptLimit` |
| `/persistent-eval` | Replace `eval_python` and `eval_node` with scripts run through permitted `bash` calls. No kernel state persists across calls | `persistentEval` |
| `/context-compaction` | DSH owns context pressure checks and overflow recovery | `contextCompaction` |

**Manual compaction.** The `awesome` preset intentionally sets `auto: false` on `@deepseek-ai/dsh-compaction-basic` and keeps `/compact` available. No change is needed when upgrading. The optimizer neither triggers compaction nor overrides the preset's settings.

The corresponding root exports, types and services are gone. Telemetry summaries no longer expose `ptcSubCalls`, `recoveryNotices`, `failureRecovery`, `compositeTools` or `contextCompaction`. `buildGuidance` no longer accepts `hasFindAndRead` or `hasEditBatch`. The composite benchmark command was retired; the outline benchmark remains available.

## Installation and configuration

This source targets DSH 0.4 (`>=0.4.0-rc.1 <0.5.0-0`, declared in `engines.dsh`) and Node.js ≥22. It shares Cordis, Schemastery and `@deepseek-ai/dsh-llm` with the host. The official agent loop and file tools used in tests are development dependencies, not runtime peers.

Install the published bundle:

```bash
dsh plugin --profile web add dsh-awesome-optimizer
```

To test this checkout before publishing, run `npm run setup:local`, then `dsh plugin --profile web add .` from the checkout. The bundle inserts `agent-optimizer` via [cordis.patch.yml](cordis.patch.yml). A `node_modules` link alone does not enable it. If DSH reports `patch: entry "agent-optimizer" not found`, verify that `dsh --profile web --dump-config` shows exactly one optimizer row and that `dsh-awesome-optimizer` is in the profile manifest's `dsh.profile.bundles`. Restart the existing DSH host and test in a new session after changing its profile.

This example overrides the bundle row in the profile; keep any unrelated options when editing it:

```yaml
- id: agent-optimizer
  config:
    customPrompt:
      placement: suffix
    runtimePolicy:
      mode: enforce
      noProgressLimit: 2
    fileMutationPolicy:
      mode: observe
    telemetry:
      enabled: true
      trackStreams: true
```

### Telemetry only

If the package is resolvable in the profile but the bundle is not mounted, insert this standalone entry. **Do not mount both.** Use `telemetry.cacheDiagnosticsPath` in the bundle or `cacheDiagnosticsPath` directly in the standalone plugin. Replace the example with a dedicated absolute path.

```yaml
- insert:
    - id: agent-optimizer-telemetry
      name: dsh-awesome-optimizer/telemetry
      config:
        cacheDiagnosticsPath: C:/Users/Example/.dsh/diagnostics/cache-http.jsonl
```

The standalone entry does not import convergence, the LLM runtime or a tool pipeline. Omit the path to disable HTTP logging. Before the next record would exceed **8 MiB**, the active file is renamed to `.1` and writing continues. Only one archive is retained. Use one writer per path. See [HTTP cache diagnostics](cache-diagnostics.md).

## Features and entry points

- **Prompts `/custom-prompt`**: appends global `$DSH_HOME/SYSTEM.md` (normally `~/.dsh/SYSTEM.md`) and the active local workspace's `.dsh/SYSTEM.md` by default. Supports `concat`, `workspace-override`, `global-only`, `workspace-only` and hot reload. Remote sessions do not read the local checkout's prompt. `injectEnvironmentFacts` is opt-in. Use `replace-all` explicitly to filter non-optimizer sections from new assemblies; it does not clear system text already committed to a session. Only enable workspace prompts for trusted repositories.
- **Policies `/policy`, `/mutation-policy`**: the bundle shares one set of event listeners and runs runtime checks before write checks. Both policies independently support `off`, `observe` and `enforce`. Runtime enforcement defaults to a no-progress threshold of two failures, a 4096-byte command limit and a 512-byte inline script limit. It also guards against chained publishing and Playwright file URLs. Set `disallowChainedHeavyCommands: true` to restrict test and build chains. File mutation defaults to observation; enforcement blocks large full writes to existing files when editing is available (8192-byte threshold). These are not a substitute for host permissions.
- **Reading `/read-guard`**: trims long lines and provides outlines for the unread tail of supported files. Host filesystem preflight checks access and size (512 KiB by default). `astOutline: auto` uses lexical analysis for ordinary files and feeds authorized snapshots to ast-grep over stdin when needed. `off` and `always` are available. Defaults: 750 ms timeout, 256 KiB output limit, lexical fallback on failure. The outline cache isolates sessions, backends, file identities, languages and versions. Defaults: 32 entries and 256 KiB. Writes, edits, patches and potentially mutating commands invalidate it. `outlineCacheHitRate` is separate from provider prompt caching.
- **Editing `/edit-recovery`**: adds nearby numbered context or ambiguity hints to failed native `edit` matches, without changing files automatically. Remote tool calls never trigger local tail reads, edit-recovery reads or file-mutation checks; native tools still apply their own host policy.
- **Convergence `/convergence`**: native-tool guidance only. New file ranges and search queries count as exploration progress. By default, `adaptive` reminds after four serial exploration steps if the latest repeats a known query, or from step 12 after six steps without progress. Successful edits start a new exploration window. Default cooldown: six steps, at most four notices per turn. `periodic` is also available. Set `injectGuidance: false` to omit static guidance but keep reminders. Historical convergence summaries do not change active turn state.
- **Telemetry `/telemetry`**: tracks requests, TTFT, tool batches, token use and cache reporting coverage. `prefixStats` separates main and auxiliary requests by DSH purpose; `prefixChanges` counts main changes only. `cacheReadGaps` distinguishes missing usage from missing valid cache counters; neither means zero hits. `getSummary(session, turn)` reads the latest tracked turn without changing it. `compareTurnSummaries` compares two results. Statistics for absent optional services are `null`.

## Local verification

Recognized literal `ast-grep outline` and `ast-grep run` queries preserve the outline cache and prior failure history. Outline cache hits still check file access and version. Writes, rewrites, shell redirections and unrecognized operations remain conservatively invalidating.

SSE repair defaults to off. Enable `telemetry.repairMalformedSse: true` if a gateway requires the compatibility fix. HTTP logging remains independently configurable.

Use a compatible DSH host, TypeScript and ast-grep with `outline --stdin --json` support. Integration tests use an offline adapter and do not send paid inference requests.

```bash
npm run setup:local
npm test
npm run typecheck
npm run benchmark:outline
npm run benchmark:tasks
```

[Outline benchmark](outline-benchmark.md) · [Task A/B benchmark](task-benchmark.md) · [MIT license](LICENSE)
