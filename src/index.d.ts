import type { Context } from '@deepseek-ai/cordis';
import type z from '@deepseek-ai/schemastery';
import type { RuntimePolicyOptions } from './runtime-policy.d.ts';
import type { FileMutationPolicyOptions } from './file-mutation-policy.d.ts';
import type { EditRecoveryOptions } from './edit-recovery.d.ts';
import type { ReadGuardOptions } from './read-guard.d.ts';
import type { ConvergenceOptions, ConvergenceSignal } from './convergence.d.ts';
import type { CustomPromptOptions } from './custom-prompt.d.ts';
import type { TelemetryOptions } from './telemetry.d.ts';

export interface AgentOptimizerConfig {
  enabled?: boolean;
  runtimePolicy?: RuntimePolicyOptions;
  policy?: RuntimePolicyOptions;
  fileMutationPolicy?: FileMutationPolicyOptions;
  mutationPolicy?: FileMutationPolicyOptions;
  editRecovery?: EditRecoveryOptions;
  readGuard?: ReadGuardOptions;
  convergence?: ConvergenceOptions;
  customPrompt?: CustomPromptOptions;
  telemetry?: TelemetryOptions;
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'optimizer-convergence': { kind: 'optimizer-convergence'; form: 'notice'; summary: string; signal?: ConvergenceSignal };
  }
}

export declare const name: string;
export declare const inject: string[];
export declare const Config: z<AgentOptimizerConfig>;
export declare function apply(ctx: Context, config?: AgentOptimizerConfig): void;

export {
  applyRuntimePolicy,
  RuntimePolicyConfig,
  RuntimePolicyManager,
  POLICY_SOURCE,
  type RuntimePolicyOptions,
  type RuntimePolicySummary
} from './runtime-policy.d.ts';
export {
  applyFileMutationPolicy,
  FileMutationPolicyConfig,
  FileMutationPolicyManager,
  MUTATION_SOURCE,
  type FileMutationPolicyOptions,
  type FileMutationPolicySummary
} from './file-mutation-policy.d.ts';
export {
  EditRecoveryConfig,
  isEditMatchFailure,
  findBestEditMatch,
  buildEditFailureHint,
  applyEditRecovery,
  type EditRecoveryOptions,
  type EditRecoveryStats,
  type EditMatchLocation,
  type EditMatchResult,
  type EditRecoveryService
} from './edit-recovery.d.ts';
export {
  READ_GUARD_SOURCE,
  ReadGuardConfig,
  truncateLongLines,
  extractCodeOutline,
  formatCodeOutline,
  applyReadGuard,
  type ReadGuardOptions,
  type ReadGuardStats,
  type ReadGuardService,
  type OutlineEntry
} from './read-guard.d.ts';
export {
  applyConvergence,
  ConvergenceConfig,
  SOURCE as CONVERGENCE_SOURCE,
  buildGuidance,
  GUIDANCE,
  REMINDER,
  type BuildGuidanceOptions,
  type ConvergenceMode,
  type ConvergenceSignal,
  type ConvergenceOptions,
  type ConvergenceSummary,
  type ConvergenceService
} from './convergence.d.ts';
export {
  CustomPromptManager,
  CustomPromptConfig,
  applyCustomPrompt,
  SECTION_NAME as CUSTOM_PROMPT_SECTION,
  ENVIRONMENT_FACTS_SECTION,
  formatEnvironmentFacts,
  detectPythonEnv,
  resetPythonCacheForTesting,
  type PythonEnvInfo,
  type CustomPromptOptions,
  type MergeStrategy,
  type PlacementMode
} from './custom-prompt.d.ts';
export {
  applyTelemetry,
  TelemetryConfig,
  AgentTelemetryManager,
  compareTurnSummaries,
  type TelemetryOptions,
  type TurnTelemetrySummary,
  type TurnComparisonDelta
} from './telemetry.d.ts';

declare const plugin: { name: typeof name; inject: typeof inject; Config: typeof Config; apply: typeof apply };
export default plugin;
