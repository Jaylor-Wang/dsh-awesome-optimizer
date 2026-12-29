import type { Context } from '@deepseek-ai/cordis';
import type z from '@deepseek-ai/schemastery';

export declare const name: 'agent-optimizer-custom-prompt';
export declare const inject: ['systemPrompt'];
export declare const SOURCE: 'optimizer-custom-prompt';
export declare const SECTION_NAME: 'optimizer:custom-prompt';
export declare const ENVIRONMENT_FACTS_SECTION: 'optimizer:environment-facts';
export declare const DEFAULT_SECTION_ORDER = 10300;

export type MergeStrategy = 'concat' | 'workspace-override' | 'global-only' | 'workspace-only';
export type PlacementMode = 'replace-all' | 'suffix';

export interface CustomPromptOptions {
  enabled?: boolean;
  globalFile?: string;
  workspaceFile?: string;
  /** Defaults to suffix, preserving host and preset prompt sections. */
  placement?: PlacementMode;
  sectionOrder?: number;
  sectionName?: string;
  mergeStrategy?: MergeStrategy;
  hotReload?: boolean;
  /** Maximum workspace prompt directories cached and watched simultaneously. Default: 32. */
  maxWatchedWorkspaces?: number;
  interpolate?: boolean;
  /** Opt into host-specific facts for local workspaces. Default: false. */
  injectEnvironmentFacts?: boolean;
  includeCliFacts?: boolean;
  extraEnvironmentFacts?: string[];
}

export interface PythonEnvInfo {
  bin: string;
  version: string;
}

export declare const CustomPromptConfig: z<CustomPromptOptions>;

export declare function detectPythonEnv(spawnSyncFn?: any): PythonEnvInfo | null;
export declare function resetPythonCacheForTesting(): void;
export declare function formatEnvironmentFacts(
  processRef?: { version?: string; platform?: string; arch?: string },
  pythonDetector?: () => PythonEnvInfo | null,
  options?: { includeCliFacts?: boolean; extraFacts?: string[] }
): string;

export declare function resolveDshHome(env?: NodeJS.ProcessEnv): string;
export declare function resolveGlobalPath(filePath?: string, env?: NodeJS.ProcessEnv): string;
export declare function resolveWorkspacePath(workspaceRoot?: string | null, relativeOrPath?: string): string | null;
export declare function resolveWorkspaceRoot(ctx: Context, context?: any): string | null;

export declare class CustomPromptManager {
  readonly config: CustomPromptOptions;
  readonly globalFilePath: string;
  constructor(options?: CustomPromptOptions);
  loadGlobal(): void;
  loadWorkspace(workspaceRoot?: string | null): string | null;
  getGlobalPrompt(): string;
  getWorkspacePrompt(workspaceRoot?: string | null): string;
  getEffectivePrompt(workspaceRoot?: string | null): string;
  reload(): void;
  dispose(): void;
}

export declare function applyCustomPrompt(ctx: Context, rawConfig?: CustomPromptOptions): CustomPromptManager | null;

export declare const Config: typeof CustomPromptConfig;
export declare function apply(ctx: Context, config?: CustomPromptOptions): void;

declare const _default: {
  name: typeof name;
  inject: typeof inject;
  Config: typeof Config;
  apply: typeof apply;
};
export default _default;
