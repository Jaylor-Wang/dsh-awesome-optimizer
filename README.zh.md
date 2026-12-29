# dsh-awesome-optimizer

[English](README.md) | 中文

[![npm version](https://img.shields.io/npm/v/dsh-awesome-optimizer.svg?color=blue)](https://www.npmjs.com/package/dsh-awesome-optimizer)
[![license](https://img.shields.io/github/license/Jaylor-Wang/dsh-awesome-optimizer.svg)](LICENSE)
[![GitHub release](https://img.shields.io/github/v/release/Jaylor-Wang/dsh-awesome-optimizer.svg)](https://github.com/Jaylor-Wang/dsh-awesome-optimizer/releases)
[![Tests](https://img.shields.io/badge/tests-100%20passed-brightgreen.svg)](test/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict%20Types-blue.svg)](src/)

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供运行防护、提示词管理、原生读写辅助、收敛提醒与缓存诊断。**不注册自定义工具，不改写工具注册表，不接管工具执行、审批或上下文压缩。**

## 从 4.9 迁移（破坏性变更）

以下说明对应当前源码，不代表 npm 已发布版本。升级前请清理旧的 profile 配置、应用导入及全局和工作区 `SYSTEM.md` 中的旧工具指令。

| 移除的子路径 | 替代方式 | 删除的配置 |
| --- | --- | --- |
| `/composite-tools` | `find_and_read` 改为 `grep` 后按范围 `read`；`edit_batch` 改用 `apply_patch` 或逐次 `edit` | `compositeTools` |
| `/recovery` | 不再保存或重放 `retry_failed_write` 的载荷。核实文件状态、修正参数后再用 `write` | `recoverFailedWrites`、`runtimePolicy.recoveryAttemptLimit` |
| `/persistent-eval` | `eval_python`、`eval_node` 改用宿主允许的 `bash` 执行脚本，调用间不保留内核状态 | `persistentEval` |
| `/context-compaction` | 由 DSH 的压缩后端负责压力检查和溢出恢复 | `contextCompaction` |

**手动压缩。** `awesome` 预设有意将 `@deepseek-ai/dsh-compaction-basic` 设为 `auto: false`，并保留 `/compact` 命令。升级时无需更改此设置。优化器不会自行触发压缩或覆盖预设的配置。

上述子路径的根导出、类型和服务一并移除。遥测摘要不再包含 `ptcSubCalls`、`recoveryNotices`、`failureRecovery`、`compositeTools`、`contextCompaction`。`buildGuidance` 不再接受 `hasFindAndRead` 和 `hasEditBatch`。原有复合工具基准命令已移除，保留大纲基准。

## 安装和配置

当前源码面向 DSH 0.4（`engines.dsh` 声明 `>=0.4.0-rc.1 <0.5.0-0`）和 Node.js ≥22，并与宿主共享 Cordis、Schemastery 和 `@deepseek-ai/dsh-llm`。测试使用的官方 Agent 循环与文件工具仅为开发依赖，不是运行时 peer 依赖。

安装已发布的完整插件：

```bash
dsh plugin --profile web add dsh-awesome-optimizer
```

未发布的本地源码可在仓库根目录先运行 `npm run setup:local`，再运行 `dsh plugin --profile web add .`。完整插件通过 [cordis.patch.yml](cordis.patch.yml) 插入 `agent-optimizer`；只出现在 `node_modules` 并不等于启用。如果报 `patch: entry "agent-optimizer" not found`，请用 `dsh --profile web --dump-config` 核对是否恰有一条优化器记录，并检查 profile 清单的 `dsh.profile.bundles` 是否包含 `dsh-awesome-optimizer`。更改 profile 后，重启原 DSH 宿主，并在新会话中验证。

以下示例在 profile 层覆盖组合包配置；编辑时请保留其他已有设置：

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

### 只开启遥测

若 profile 能解析本包，但未挂载完整插件，可单独插入以下条目。**不要同时加载两种方式。** 完整插件使用 `telemetry.cacheDiagnosticsPath`，独立入口直接使用 `cacheDiagnosticsPath`。请替换为本机专用绝对路径。

```yaml
- insert:
    - id: agent-optimizer-telemetry
      name: dsh-awesome-optimizer/telemetry
      config:
        cacheDiagnosticsPath: C:/Users/Example/.dsh/diagnostics/cache-http.jsonl
```

独立入口不加载收敛逻辑、LLM 运行库或工具执行管线。省略路径即关闭 HTTP 日志。每个文件上限 **8 MiB**，下一条记录将越界时先把当前文件改名为 `.1`，再继续写入；仅保留一份归档。每个路径只供一个写入者使用。详见 [HTTP 缓存诊断](cache-diagnostics.md)。

## 保留的能力

- **提示词 `/custom-prompt`**：默认追加全局 `$DSH_HOME/SYSTEM.md`（通常为 `~/.dsh/SYSTEM.md`）及当前本地工作区的 `.dsh/SYSTEM.md`，支持 `concat`、`workspace-override`、`global-only`、`workspace-only` 与热更新。远程会话不读取本地检出目录的规则。`injectEnvironmentFacts` 默认关闭。显式设置 `replace-all` 可过滤新组装中的非优化器章节，不会清除该会话已经提交的系统消息。只在可信工作区启用工作区规则。
- **运行与文件策略 `/policy`、`/mutation-policy`**：完整插件共用一组事件监听，先检查运行策略，再检查写入。两者各自支持 `off`、`observe`、`enforce`。运行策略默认强制执行，拦截无进展的重复失败（默认 2 次）、超长命令（4096 字节）和内联脚本（512 字节），限制串联发布和 Playwright 文件协议。`disallowChainedHeavyCommands: true` 还会限制测试和构建串联。文件策略默认仅观察；改为 `enforce` 后，在可编辑时阻止对已存在文件的大体积全量写入（默认 8192 字节）。策略不能替代宿主权限控制。
- **读取 `/read-guard`**：截断超长行，对支持的语言提供未读部分大纲。先通过宿主文件服务检查路径、文件大小和访问权限，默认检查上限 512 KiB。`astOutline: auto` 对常规文件使用词法分析，必要时将经过检查的内容通过 stdin 交给 ast-grep；可设 `off` 或 `always`。默认超时 750 ms，输出上限 256 KiB，失败时回退词法分析。大纲缓存按会话、后端、文件身份、语言与版本隔离，默认 32 项、256 KiB。写入、编辑、补丁和可能修改文件的命令会使其失效。`outlineCacheHitRate` 与上游模型缓存命中率不同。
- **编辑 `/edit-recovery`**：原生 `edit` 匹配失败时附加有行号的附近内容或歧义提示，不自动修改文件。远程工具调用不会触发本地大纲读取、编辑恢复读取或文件改写检查，原生工具仍使用宿主自身的权限策略。
- **收敛 `/convergence`**：仅引导使用原生工具。新的文件范围和搜索查询计为探索进展。默认 `adaptive` 在连续 4 步单工具探索且最近一步为重复查询时提醒，也会在第 12 步起连续 6 步无进展时提醒。成功编辑后，读过的范围可以重新计为进展。默认冷却 6 步，每轮最多 4 次。也支持 `periodic`。`injectGuidance: false` 可关闭静态指引而保留提醒。查询历史摘要不会修改活动轮次状态。
- **遥测 `/telemetry`**：记录请求、首字延迟、工具批次、Token 用量与缓存覆盖率。`prefixStats` 按 DSH 的 `purpose` 区分主对话与辅助请求，`prefixChanges` 仅统计主对话。`cacheReadGaps` 区分未收到用量和缺少有效缓存计数，均不视为零命中。`getSummary(session, turn)` 只读最近跟踪的轮次，`compareTurnSummaries` 比较两次结果。未挂载的可选模块统计为 `null`。

## 本地验证

识别为只读的 `ast-grep outline` 和 `ast-grep run` 单条查询保留大纲缓存及此前的失败记录。命中缓存仍检查文件访问权限和版本。写入、改写、重定向和无法明确识别的操作仍会使缓存失效。

SSE 修复默认关闭。网关需要兼容修复时，可设置 `telemetry.repairMalformedSse: true`。HTTP 诊断日志可独立配置。

使用兼容的 DSH 宿主、TypeScript 和支持 `outline --stdin --json` 的 ast-grep。测试使用离线适配器，不发起付费推理请求。

```bash
npm run setup:local
npm test
npm run typecheck
npm run benchmark:outline
npm run benchmark:tasks
```

[大纲基准说明](outline-benchmark.md) · [任务 A/B 基准](task-benchmark.md) · [MIT 许可证](LICENSE)
