import z from '@deepseek-ai/schemastery';
import { applyRuntimePolicy, RuntimePolicyConfig, RuntimePolicyManager, POLICY_SOURCE } from './runtime-policy.js';
import { applyFileMutationPolicy, FileMutationPolicyConfig, FileMutationPolicyManager, MUTATION_SOURCE } from './file-mutation-policy.js';
import { attachPolicies, service } from './policy-hooks.js';
import { getFsService } from './fs-preflight.js';
import { applyEditRecovery, EditRecoveryConfig, isEditMatchFailure, findBestEditMatch, buildEditFailureHint } from './edit-recovery.js';
import { applyReadGuard, ReadGuardConfig, READ_GUARD_SOURCE, truncateLongLines } from './read-guard.js';
import { extractCodeOutline, formatCodeOutline } from './code-outline.js';
import { applyConvergence, ConvergenceConfig, SOURCE as CONVERGENCE_SOURCE, buildGuidance, GUIDANCE, REMINDER } from './convergence.js';
import { applyCustomPrompt, CustomPromptConfig, CustomPromptManager, SECTION_NAME as CUSTOM_PROMPT_SECTION, ENVIRONMENT_FACTS_SECTION, formatEnvironmentFacts, detectPythonEnv, resetPythonCacheForTesting } from './custom-prompt.js';
import { applyTelemetry, TelemetryConfig, AgentTelemetryManager, compareTurnSummaries } from './telemetry.js';

export const name = 'dsh-awesome-optimizer';
export const inject = ['systemPrompt'];

export const Config = z.object({
  enabled: z.boolean().default(true),
  runtimePolicy: RuntimePolicyConfig.default({}),
  fileMutationPolicy: FileMutationPolicyConfig.default({}),
  editRecovery: EditRecoveryConfig.default({}),
  readGuard: ReadGuardConfig.default({}),
  convergence: ConvergenceConfig.default({}),
  customPrompt: CustomPromptConfig.default({}),
  telemetry: TelemetryConfig.default({})
});

/**
 * Observe and guide the official DSH agent loop without registering tools.
 * Never disables @deepseek-ai/dsh-agent-loop or mutates agent/request parameters.
 */
export function apply(ctx, raw = {}) {
  const config = Config(raw);
  if (!config.enabled) return;

  const policy = raw.runtimePolicy ?? raw.policy ?? config.runtimePolicy;
  const files = raw.fileMutationPolicy ?? raw.mutationPolicy ?? config.fileMutationPolicy;
  const wd = service(ctx, 'workingDirectory');
  const runtime = policy.mode === 'off' ? null : new RuntimePolicyManager(policy, wd);
  const mutation = files.mode === 'off' ? null : new FileMutationPolicyManager(files, getFsService(ctx), wd);
  attachPolicies(ctx, runtime, mutation);
  if (runtime) ctx.provide('runtimePolicy', runtime);
  if (mutation) ctx.provide('fileMutationPolicy', mutation);

  const editRecoveryConfig = raw.editRecovery ?? config.editRecovery ?? {};
  const editRecoveryService = applyEditRecovery(ctx, editRecoveryConfig);
  if (editRecoveryService) ctx.provide('editRecovery', editRecoveryService);

  const readGuardConfig = raw.readGuard ?? config.readGuard ?? {};
  const readGuardService = applyReadGuard(ctx, readGuardConfig);
  if (readGuardService) ctx.provide('readGuard', readGuardService);

  const convergenceConfig = raw.convergence ?? config.convergence ?? {};
  const convergenceService = applyConvergence(ctx, convergenceConfig);
  if (convergenceService) ctx.provide('convergenceGuidance', convergenceService);

  const customPromptConfig = raw.customPrompt ?? config.customPrompt ?? {};
  const customPromptManager = applyCustomPrompt(ctx, customPromptConfig);
  if (customPromptManager) ctx.provide('customPrompt', customPromptManager);

  const telemetryConfig = raw.telemetry ?? config.telemetry ?? {};
  const telemetryManager = applyTelemetry(ctx, telemetryConfig);
  if (telemetryManager) ctx.provide('agentTelemetry', telemetryManager);
}

export {
  applyRuntimePolicy,
  RuntimePolicyConfig,
  RuntimePolicyManager,
  applyFileMutationPolicy,
  FileMutationPolicyConfig,
  FileMutationPolicyManager,
  applyTelemetry,
  TelemetryConfig,
  AgentTelemetryManager,
  compareTurnSummaries,
  truncateLongLines,
  applyReadGuard,
  ReadGuardConfig,
  READ_GUARD_SOURCE,
  extractCodeOutline,
  formatCodeOutline,
  applyEditRecovery,
  EditRecoveryConfig,
  isEditMatchFailure,
  findBestEditMatch,
  buildEditFailureHint,
  applyConvergence,
  ConvergenceConfig,
  CONVERGENCE_SOURCE,
  POLICY_SOURCE,
  MUTATION_SOURCE,
  CUSTOM_PROMPT_SECTION,
  ENVIRONMENT_FACTS_SECTION,
  formatEnvironmentFacts,
  detectPythonEnv,
  resetPythonCacheForTesting,
  CustomPromptManager,
  CustomPromptConfig,
  applyCustomPrompt,
  buildGuidance,
  GUIDANCE,
  REMINDER
};

export default { name, inject, Config, apply };
