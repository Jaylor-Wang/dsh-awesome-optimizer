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

Requires Node.js ≥22. The full plugin uses the host's compatible Cordis, Schemastery and `@deepseek-ai/dsh-llm` (`>=0.3.0-rc.1 <0.4.0-0`). `@deepseek-ai/dsh-tools` is a development dependency for official-loop integration tests only, not a runtime peer.

Install the published bundle:

```bash
dsh plugin --profile web add dsh-awesome-optimizer
```

The bundle inserts `agent-optimizer` via [cordis.patch.yml](cordis.patch.yml). This example overrides the profile row; preserve any existing options you need when replacing the whole config. Choose `suffix` to append custom text without dropping host instructions:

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

- **Prompts `/custom-prompt`**: combines global `~/.dsh/SYSTEM.md` and workspace `.dsh/SYSTEM.md`, supports `concat`, `workspace-override`, `global-only`, `workspace-only` and watches for file changes. The default `replace-all` replaces non-optimizer sections when custom text exists. Use `suffix` to retain official and third-party instructions. Enable workspace prompts only in trusted workspaces.
- **Policies `/policy`, `/mutation-policy`**: the bundle shares one set of event listeners and runs runtime checks before write checks. Both policies independently support `off`, `observe` and `enforce`. Runtime enforcement defaults to a no-progress threshold of two failures, a 4096-byte command limit and a 512-byte inline script limit. It also guards against chained publishing and Playwright file URLs. Set `disallowChainedHeavyCommands: true` to restrict test and build chains. File mutation defaults to observation; enforcement blocks large full writes to existing files when editing is available (8192-byte threshold). These are not a substitute for host permissions.
- **Reading `/read-guard`**: trims long lines and provides outlines for the unread tail of supported files. Host filesystem preflight checks access and size (512 KiB by default). `astOutline: auto` uses lexical analysis for ordinary files and feeds authorized snapshots to ast-grep over stdin when needed. `off` and `always` are available. Defaults: 750 ms timeout, 256 KiB output limit, lexical fallback on failure. The outline cache isolates sessions, backends, file identities, languages and versions. Defaults: 32 entries and 256 KiB. Writes, edits, patches and shell execution invalidate it. `outlineCacheHitRate` is separate from provider prompt caching.
- **Editing `/edit-recovery`**: adds nearby numbered context or ambiguity hints to failed native `edit` matches, without changing files automatically.
- **Convergence `/convergence`**: native-tool guidance only, no admission changes. The default `adaptive` mode notices four consecutive single-tool reads or a stall (step 12 onward, six steps without progress). Default cooldown: six steps, at most four notices per turn. `periodic` is also available. Set `injectGuidance: false` to omit static guidance but keep reminders.
- **Telemetry `/telemetry`**: tracks requests, TTFT, tool batches, token use and cache reporting coverage. `prefixStats` separates main and auxiliary requests by DSH purpose; `prefixChanges` counts main changes only. `cacheReadGaps` distinguishes missing usage from missing valid cache counters; neither means zero hits. `getSummary(session, turn)` reads the latest tracked turn without changing it. `compareTurnSummaries` compares two results. Statistics for absent optional services are `null`.

## Local verification

Use a compatible DSH host, TypeScript and ast-grep with `outline --stdin --json` support. Integration tests use an offline adapter and do not send paid inference requests.

```bash
npm run setup:local
npm test
npm run typecheck
npm run benchmark:outline
```

[Outline benchmark](outline-benchmark.md) · [MIT license](LICENSE)
