import type { Plugin } from '@deepseek-ai/cordis';
import type { MessageSource } from '@deepseek-ai/dsh-llm/types';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import optimizer, {
  type AgentOptimizerConfig,
  type TurnTelemetrySummary,
  compareTurnSummaries
} from 'dsh-awesome-optimizer';
import policyPlugin, { type RuntimePolicyOptions } from 'dsh-awesome-optimizer/policy';
import mutationPlugin, { type FileMutationPolicyOptions } from 'dsh-awesome-optimizer/mutation-policy';
import editRecoveryPlugin, { type EditRecoveryOptions, buildEditFailureHint } from 'dsh-awesome-optimizer/edit-recovery';
import readGuardPlugin, { type ReadGuardOptions, extractCodeOutline, formatCodeOutline } from 'dsh-awesome-optimizer/read-guard';
import convergencePlugin, {
  buildGuidance,
  type ConvergenceOptions,
  type ConvergenceSignal
} from 'dsh-awesome-optimizer/convergence';
import customPromptPlugin, { type CustomPromptOptions } from 'dsh-awesome-optimizer/custom-prompt';
import telemetryPlugin, { type TelemetryOptions } from 'dsh-awesome-optimizer/telemetry';
const config: AgentOptimizerConfig = {
  enabled: true,
  runtimePolicy: { mode: 'enforce', noProgressLimit: 2, maxShellCommandBytes: 4096, maxInlineScriptBytes: 512 },
  fileMutationPolicy: { mode: 'observe', minLargeWriteBytes: 8192 },
  editRecovery: { enabled: true, contextLines: 6, maxSnippetLines: 20 },
  readGuard: { enabled: true, maxLineChars: 1500, injectTailOutline: true, maxOutlineEntries: 20, maxCacheEntries: 32, maxCacheBytes: 262144, astOutline: 'auto', astTimeoutMs: 750, astMaxOutputBytes: 262144, astGrepCommand: 'ast-grep' },
  convergence: {
    enabled: true,
    mode: 'adaptive',
    injectGuidance: true,
    cooldownSteps: 6,
    serialReadThreshold: 4,
    longTailStepThreshold: 12,
    stallStepsThreshold: 6,
    softStepBudget: 8
  },
  customPrompt: { enabled: true, placement: 'replace-all', includeCliFacts: false },
  telemetry: { enabled: true, trackStreams: true }
};
const plugins: Plugin[] = [
  optimizer,
  policyPlugin,
  mutationPlugin,
  editRecoveryPlugin,
  readGuardPlugin,
  convergencePlugin,
  customPromptPlugin,
  telemetryPlugin
];
const convergenceNotice: MessageSource = {
  kind: 'optimizer-convergence',
  form: 'notice',
  summary: 'Reassess remaining work.',
  signal: 'serial-exploration'
};
createUserMessage({ content: [{ type: 'text', text: 'Reassess.' }], source: convergenceNotice });

const sampleDelta = compareTurnSummaries(
  { modelRequests: 4, toolCalls: 3, parallelismRatio: 1 } as Partial<TurnTelemetrySummary>,
  { modelRequests: 2, toolCalls: 1, parallelismRatio: 1 } as Partial<TurnTelemetrySummary>
);

const subConfigs: [
  RuntimePolicyOptions,
  FileMutationPolicyOptions,
  EditRecoveryOptions,
  ReadGuardOptions,
  ConvergenceOptions,
  CustomPromptOptions,
  TelemetryOptions
] = [
  { mode: 'enforce', disallowChainedHeavyCommands: true },
  { mode: 'observe' },
  { contextLines: 5, maxSnippetLines: 15, maxHintBytes: 1024 },
  { maxLineChars: 1500, injectTailOutline: true, maxOutlineEntries: 20 },
  { softStepBudget: 6 },
  { placement: 'replace-all', includeCliFacts: true, extraEnvironmentFacts: ['- Custom fact'], maxWatchedWorkspaces: 16 },
  { trackStreams: true, onTurnSummary(summary) {
    const rate: number | null | undefined = summary.readGuard?.outlineCacheHitRate;
    const counts: number[] | null = summary.readGuard && [
      summary.readGuard.outlineCacheLookups, summary.readGuard.outlineCacheHits,
      summary.readGuard.outlineCacheMisses, summary.readGuard.outlineCacheBypasses,
      summary.readGuard.outlineCacheInvalidations
    ];
    const cacheRead: number | null = summary.usage.cacheReadTokens;
    const coverage: number = summary.cacheUsageCoverage.readReported;
    const cacheDiagnostics: number[] = [summary.cacheReadGaps.noUsage, summary.cacheReadGaps.missingCounter,
      summary.prefixStats.main.comparisons, summary.prefixStats.auxiliary.changes];
    void cacheDiagnostics;
    const editHints: number | undefined = summary.editRecovery?.hintsAttached;
    const reminders: number | undefined = summary.convergenceGuidance?.remindersSent;
    const lastSignal: ConvergenceSignal | null | undefined = summary.convergenceGuidance?.lastSignal;
    const lastStep: number | null | undefined = summary.convergenceGuidance?.lastReminderStep;
    const serialCount: number | undefined = summary.convergenceGuidance?.signals['serial-exploration'];
    void rate;
    void counts;
    void cacheRead;
    void coverage;
    void editHints;
    void reminders;
    void lastSignal;
    void lastStep;
    void serialCount;
  } }
];

void buildGuidance({ hasRead: false, hasGrep: true });
void buildEditFailureHint('a\nb', 'c', { filePath: 'x.ts' });
void extractCodeOutline('export function demo() {}', { filePath: 'demo.ts' });
void formatCodeOutline('export function demo() {}', { filePath: 'demo.ts' });
void config;
void plugins;
void convergenceNotice;
void sampleDelta;
void subConfigs;
