import z from '@deepseek-ai/schemastery';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { CONVERGENCE_SOURCE as SOURCE } from './notice-source.js';
import { getWorkingDirectory } from './fs-preflight.js';
import { classifyToolBehavior, isSerialExploration, progressIdentity } from './tool-behavior.js';

export const name = 'agent-optimizer-convergence';
export const inject = ['systemPrompt'];
export { SOURCE };

const MAX_PROGRESS_IDENTITIES = 512;

function readSearchGuidance({ hasRead, hasGrep }) {
  const routing = [];
  if (hasRead) routing.push('Batch independent read calls for known ranges.');
  if (hasGrep) routing.push('Use grep for broad searches or when you only need locations.');
  return routing.length ? routing.join(' ') : 'Batch independent checks where possible.';
}

export function buildGuidance({ hasRead = true, hasGrep = true } = {}) {
  return [
    "Work toward the user's completion criteria with as few model round trips as practical.",
    `Use only available tools. ${readSearchGuidance({ hasRead, hasGrep })} Keep dependent steps sequential.`,
    'Prefer native edit or apply_patch for targeted changes. Run large scripts from files, not inline.',
    'Avoid redundant checks without skipping verification or permission checks.'
  ].join('\n');
}

export const GUIDANCE = buildGuidance();

export const REMINDER = 'Batch remaining actions; conclude only if criteria are met; NEVER omit verification.';

export const ConvergenceConfig = z.object({
  enabled: z.boolean().default(true),
  mode: z.union(['adaptive', 'periodic']).default('adaptive'),
  injectGuidance: z.boolean().default(true),
  stepInterval: z.number().step(1).min(1).max(10000).default(8),
  cooldownSteps: z.number().step(1).min(1).max(10000).default(6),
  serialReadThreshold: z.number().step(1).min(2).max(100).default(4),
  longTailStepThreshold: z.number().step(1).min(2).max(10000).default(12),
  stallStepsThreshold: z.number().step(1).min(2).max(1000).default(6),
  maxRemindersPerTurn: z.number().step(1).min(1).max(100).default(4),
  softStepBudget: z.number().step(1).min(1).max(10000)
});

function createTurnState(turn) {
  return {
    turn,
    steps: 0,
    currentStep: 0,
    reminded: false,
    remindersSent: 0,
    reminderCharsAdded: 0,
    lastReminderStep: 0,
    lastSignal: null,
    signals: {
      'serial-exploration': 0,
      'long-tail-stall': 0,
      periodic: 0
    },
    progressIdentities: new Set(),
    stepFinalized: true,
    stepToolCount: 0,
    stepAllSerialRead: false,
    stepHadProgress: false,
    stepConcluded: false,
    stepHasError: false,
    consecutiveSerialReads: 0,
    stepsWithoutProgress: 0,
    recentBatchSizes: []
  };
}

function finalizeStepIfNeeded(state, maxRecentWindow) {
  if (state.stepFinalized || state.steps === 0) return;
  state.stepFinalized = true;
  if (state.stepToolCount === 0) return;

  if (state.stepToolCount === 1 && state.stepAllSerialRead && !state.stepHasError) {
    state.consecutiveSerialReads++;
  } else {
    state.consecutiveSerialReads = 0;
  }

  if (state.stepHadProgress) {
    state.stepsWithoutProgress = 0;
  } else {
    state.stepsWithoutProgress++;
  }

  state.recentBatchSizes.push(state.stepToolCount);
  const maxKeep = Math.max(maxRecentWindow, 6);
  if (state.recentBatchSizes.length > maxKeep) {
    state.recentBatchSizes.splice(0, state.recentBatchSizes.length - maxKeep);
  }
}

function onStepStart(state, step, maxRecentWindow) {
  finalizeStepIfNeeded(state, maxRecentWindow);
  state.steps++;
  state.currentStep = step ?? state.steps;
  state.stepFinalized = false;
  state.stepToolCount = 0;
  state.stepAllSerialRead = true;
  state.stepHadProgress = false;
  state.stepConcluded = false;
  state.stepHasError = false;
}

function recordToolResult(state, toolName, args, isError, concludesTurn, cwd, host) {
  const behavior = classifyToolBehavior(toolName, args);
  state.stepToolCount++;
  if (!isSerialExploration(toolName, behavior)) state.stepAllSerialRead = false;
  if (concludesTurn === true) state.stepConcluded = true;
  if (isError) {
    state.stepHasError = true;
    return;
  }
  if (behavior.kind === 'mutation') {
    state.progressIdentities.clear();
    state.stepHadProgress = true;
    return;
  }
  if (behavior.kind === 'exploration' || behavior.kind === 'verification') {
    const key = progressIdentity(toolName, args, cwd, host);
    if (key === null) return;
    if (!state.progressIdentities.delete(key)) state.stepHadProgress = true;
    state.progressIdentities.add(key);
    if (state.progressIdentities.size > MAX_PROGRESS_IDENTITIES) {
      state.progressIdentities.delete(state.progressIdentities.values().next().value);
    }
  }
}

function replayArguments(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

function onReminderCommitted(state, event) {
  state.reminded = true;
  state.remindersSent++;
  state.lastReminderStep = state.currentStep || state.steps;
  const text = Array.isArray(event.data?.content)
    ? event.data.content
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
    : '';
  state.reminderCharsAdded += text.length || REMINDER.length;
  const signal = event.data?.source?.signal;
  if (signal && Object.prototype.hasOwnProperty.call(state.signals, signal)) {
    state.lastSignal = signal;
    state.signals[signal]++;
  } else {
    state.lastSignal = 'periodic';
    state.signals.periodic++;
  }
}

function isHealthyHighParallel(state, stallStepsThreshold) {
  const minSamples = Math.min(stallStepsThreshold, 3);
  const recent = state.recentBatchSizes.slice(-stallStepsThreshold);
  if (recent.length < minSamples) return false;
  const avg = recent.reduce((sum, n) => sum + n, 0) / recent.length;
  return avg >= 2;
}

function evaluateReminder(state, currentStep, config) {
  if (config.mode === 'periodic') {
    const interval = config.stepInterval ?? 8;
    const nextDueStep = state.lastReminderStep > 0 ? state.lastReminderStep + interval : interval;
    if (currentStep < nextDueStep) return null;
    return {
      signal: 'periodic',
      text: REMINDER,
      summary: 'Batch remaining actions; conclude only if criteria are met.'
    };
  }

  const highParallel = isHealthyHighParallel(state, config.stallStepsThreshold);
  const effectiveCooldown = highParallel ? config.cooldownSteps * 2 : config.cooldownSteps;
  if (state.lastReminderStep > 0 && currentStep < state.lastReminderStep + effectiveCooldown) {
    return null;
  }

  if (state.consecutiveSerialReads >= config.serialReadThreshold && !state.stepHadProgress) {
    return {
      signal: 'serial-exploration',
      text: `[Step ${currentStep}: repeated exploration after ${state.consecutiveSerialReads} single-tool steps] Batch independent checks where possible. Conclude only if criteria and verification are met.`,
      summary: 'Batch independent reads instead of serial single-tool exploration.'
    };
  }

  const effectiveLongTailStep = highParallel ? config.longTailStepThreshold * 2 : config.longTailStepThreshold;
  const effectiveStallSteps = highParallel ? config.stallStepsThreshold * 2 : config.stallStepsThreshold;
  if (currentStep >= effectiveLongTailStep && state.stepsWithoutProgress >= effectiveStallSteps) {
    return {
      signal: 'long-tail-stall',
      text: `[Step ${currentStep}: ${state.stepsWithoutProgress} steps without new exploration, changes, or verification] Synthesize findings, batch remaining changes or checks, and conclude only if criteria and verification are met.`,
      summary: 'Synthesize findings and converge without omitting verification.'
    };
  }

  return null;
}

/**
 * Add lightweight convergence guidance and signal-driven soft acceleration notices
 * without taking over the official loop's control flow or termination semantics.
 */
export function applyConvergence(ctx, raw = {}) {
  const effectiveInterval = (raw.softStepBudget !== undefined && (raw.stepInterval === undefined || raw.stepInterval === 8))
    ? raw.softStepBudget
    : (raw.stepInterval ?? raw.softStepBudget ?? 8);
  const config = ConvergenceConfig({
    ...raw,
    stepInterval: effectiveInterval
  });
  if (!config.enabled) return null;

  const states = new WeakMap();
  const replayTurn = (session, turn) => {
    let state = null;
    let cwd = '';
    const calls = new Map();
    for (const { type, data } of session.snapshotEvents?.() ?? []) {
      if (type === 'workspace-root/change') {
        cwd = data?.host?.cwd ?? data?.cwd ?? '';
      } else if (type === 'turn/start') {
        if (state) break;
        if (data?.turn === turn) state = createTurnState(turn);
      } else if (!state) continue;
      else if (type === 'turn/end' && data?.turn === turn) {
        finalizeStepIfNeeded(state, config.stallStepsThreshold);
        break;
      } else if (type === 'step/start' && data?.turn === turn) {
        calls.clear();
        onStepStart(state, data.step, config.stallStepsThreshold);
      } else if (type === 'tool/call' && data?.turn === turn && data.callId) {
        calls.set(data.callId, data);
      } else if (type === 'tool/result' && data?.turn === turn) {
        const call = calls.get(data.message?.toolCallId ?? data.message?.source?.callId ?? data.message?.callId);
        const isError = Boolean(data.message?.isError || data.isError || data.error);
        recordToolResult(state, call?.name ?? data.name, replayArguments(call?.arguments), isError,
          data.concludesTurn === true, cwd, call?.host);
      } else if (type === 'step/end' && data?.turn === turn) {
        finalizeStepIfNeeded(state, config.stallStepsThreshold);
      } else if (type === 'user/message' && data?.source?.kind === SOURCE) {
        onReminderCommitted(state, { data });
      }
    }
    return state;
  };
  const stateFor = (session, turn) => {
    if (!session) return null;
    const current = states.get(session);
    if (current?.turn === turn) return current;
    const state = replayTurn(session, turn) ?? createTurnState(turn);
    states.set(session, state);
    return state;
  };

  if (config.injectGuidance && ctx.systemPrompt?.section) {
    ctx.systemPrompt.section({
      name: 'optimizer:convergence',
      order: 650,
      text: GUIDANCE,
      interpolate: false
    });
  }

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      states.set(session, createTurnState(event.data.turn));
      return;
    }
    const state = states.get(session);
    if (!state) return;
    if (event.type === 'step/start' && event.data.turn === state.turn) {
      onStepStart(state, event.data.step, config.stallStepsThreshold);
      return;
    }
    if (event.type === 'step/end' && event.data.turn === state.turn) {
      finalizeStepIfNeeded(state, config.stallStepsThreshold);
      return;
    }
    if (event.type === 'turn/end' && event.data.turn === state.turn) {
      finalizeStepIfNeeded(state, config.stallStepsThreshold);
      return;
    }
    if (event.type === 'user/message' && event.data.source?.kind === SOURCE) {
      onReminderCommitted(state, event);
    }
  });

  ctx.on('tools/result', (exec, result) => {
    if (!exec.agent || exec.parent !== undefined) return;
    const state = states.get(exec.agent.session);
    if (!state) return;
    recordToolResult(
      state,
      exec.name,
      exec.arguments,
      Boolean(result?.isError || result?.error),
      result?.concludesTurn === true,
      getWorkingDirectory(ctx, exec.agent.session),
      exec.host
    );
  });

  ctx.on('agent/pre-step', async ({ agent, turn, step, signal, messages }, next) => {
    const decision = await next();
    if (decision.kind !== 'enter' || signal.aborted) return decision;
    if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision;
    const state = stateFor(agent.session, turn);
    if (!state) return decision;

    finalizeStepIfNeeded(state, config.stallStepsThreshold);

    const maxReminders = config.maxRemindersPerTurn ?? 4;
    const currentStep = step ?? (state.steps + 1);

    if (state.remindersSent >= maxReminders) return decision;
    if (state.stepHasError) return decision;
    if (decision.messages.length === 0 && (state.stepToolCount === 0 || state.stepConcluded)) return decision;

    const evaluated = evaluateReminder(state, currentStep, config);
    if (!evaluated) return decision;

    const reminder = createUserMessage({
      content: [{ type: 'text', text: evaluated.text }],
      source: {
        kind: SOURCE,
        form: 'notice',
        summary: evaluated.summary,
        signal: evaluated.signal
      }
    });
    return { ...decision, messages: [...decision.messages, reminder] };
  }, { prepend: true });

  return {
    getSummary(session, turn) {
      const current = session ? states.get(session) : null;
      const state = !session || turn === undefined || current?.turn === turn ? current : replayTurn(session, turn);
      return {
        steps: state?.steps ?? 0,
        reminded: Boolean(state?.reminded),
        remindersSent: state?.remindersSent ?? 0,
        reminderCharsAdded: state?.reminderCharsAdded ?? 0,
        lastReminderStep: state?.lastReminderStep ? state.lastReminderStep : null,
        lastSignal: state?.lastSignal ?? null,
        signals: state
          ? { ...state.signals }
          : { 'serial-exploration': 0, 'long-tail-stall': 0, periodic: 0 },
        consecutiveSerialReads: state?.consecutiveSerialReads ?? 0,
        stepsWithoutProgress: state?.stepsWithoutProgress ?? 0
      };
    }
  };
}

export const Config = ConvergenceConfig;
export function apply(ctx, config = {}) {
  const service = applyConvergence(ctx, config);
  if (service) ctx.provide('convergenceGuidance', service);
}
export default { name, inject, Config, apply };
