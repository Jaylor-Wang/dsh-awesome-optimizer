import { createHash } from 'node:crypto';
import { auxiliaryPurpose, CacheDiagnostics } from './cache-diagnostics.js';
import z from '@deepseek-ai/schemastery';
import { CONVERGENCE_SOURCE } from './notice-source.js';
export const TelemetryConfig = z.object({
  enabled: z.boolean().default(true),
  trackStreams: z.boolean().default(true),
  onTurnSummary: z.any(),
  cacheDiagnosticsPath: z.string(),
  repairMalformedSse: z.boolean().default(false)
});

function emptyPrefixStats() {
  return { main: { comparisons: 0, changes: 0 }, auxiliary: { comparisons: 0, changes: 0 } };
}

function computeQuantile(sortedNumbers, p) {
  if (!sortedNumbers.length) return null;
  const idx = Math.max(0, Math.ceil(sortedNumbers.length * p) - 1);
  return Math.round(sortedNumbers[idx] * 100) / 100;
}

/**
 * Compare a candidate run summary against a baseline run summary.
 * Negative deltas on requests, failures, wallClockMs, and tokens indicate reductions.
 */
export function compareTurnSummaries(baseline, candidate) {
  const baseReq = baseline?.modelRequests ?? 0;
  const candReq = candidate?.modelRequests ?? 0;
  const baseTools = baseline?.toolCalls ?? 0;
  const candTools = candidate?.toolCalls ?? 0;
  const baseWall = baseline?.wallClockMs ?? 0;
  const candWall = candidate?.wallClockMs ?? 0;
  const baseIn = baseline?.usage?.inputTokens ?? 0;
  const candIn = candidate?.usage?.inputTokens ?? 0;
  const baseOut = baseline?.usage?.outputTokens ?? 0;
  const candOut = candidate?.usage?.outputTokens ?? 0;

  return {
    modelRequests: {
      baseline: baseReq,
      candidate: candReq,
      delta: candReq - baseReq
    },
    toolCalls: {
      baseline: baseTools,
      candidate: candTools,
      delta: candTools - baseTools
    },
    parallelismRatio: {
      baseline: baseline?.parallelismRatio ?? 0,
      candidate: candidate?.parallelismRatio ?? 0,
      delta: Math.round(((candidate?.parallelismRatio ?? 0) - (baseline?.parallelismRatio ?? 0)) * 100) / 100
    },
    failedToolCalls: {
      baseline: baseline?.failedToolCalls ?? 0,
      candidate: candidate?.failedToolCalls ?? 0,
      delta: (candidate?.failedToolCalls ?? 0) - (baseline?.failedToolCalls ?? 0)
    },
    wallClockMs: {
      baseline: baseWall,
      candidate: candWall,
      delta: Math.round((candWall - baseWall) * 100) / 100
    },
    inputTokens: {
      baseline: baseIn,
      candidate: candIn,
      delta: candIn - baseIn
    },
    outputTokens: {
      baseline: baseOut,
      candidate: candOut,
      delta: candOut - baseOut
    },
    prefixChanges: {
      baseline: baseline?.prefixChanges ?? 0,
      candidate: candidate?.prefixChanges ?? 0
    },
    bothCompleted: baseline?.turnOutcome === 'completed' && candidate?.turnOutcome === 'completed'
  };
}

/**
 * Non-invasive telemetry collector for turn/step round-trips, tool parallelism,
 * policy interceptions, and stream token/latency metrics.
 */
export class AgentTelemetryManager {
  constructor(ctx, config = {}) {
    this.ctx = ctx;
    this.config = TelemetryConfig(config);
    this.sessionStates = new WeakMap();
    this.sessionsById = new Map();
    this.activeSessionRef = null;
    this.previousHistories = new WeakMap();
    this.#sessionFinalizer = new FinalizationRegistry(({ id, ref }) => {
      if (this.sessionsById.get(id) === ref) {
        this.sessionsById.delete(id);
      }
    });
  }

  #sessionFinalizer;

  get activeSession() {
    return this.activeSessionRef?.deref() ?? null;
  }

  set activeSession(session) {
    this.activeSessionRef = session && typeof session === 'object' ? new WeakRef(session) : null;
  }

  #getSessionById(id) {
    const entry = this.sessionsById.get(id);
    if (!entry) return undefined;
    const session = entry instanceof WeakRef ? entry.deref() : entry;
    if (!session) {
      this.sessionsById.delete(id);
      return undefined;
    }
    return session;
  }

  #getService(key) {
    try {
      return this.ctx?.get?.(key);
    } catch {
      return undefined;
    }
  }

  #digestMessage(message) {
    if (message && typeof message === 'object') {
      return createHash('sha256').update(JSON.stringify(message)).digest('hex');
    }
    return createHash('sha256').update(String(message)).digest('hex');
  }
  #createTurnState(turn) {
    return {
      turn,
      startedAt: performance.now(),
      endedAt: null,
      steps: 0,
      currentStep: 0,
      stepToolCounts: new Map(),
      assistantMessages: 0,
      toolCalls: 0,
      failedToolCalls: 0,
      reminders: 0,
      turnOutcome: null,
      streamAttempts: [],
      prefixStats: emptyPrefixStats()
    };
  }

  stateFor(session, turn) {
    if (!session) return null;
    let state = this.sessionStates.get(session);
    const targetTurn = turn ?? state?.turn ?? 1;
    if (!state || state.turn !== targetTurn) {
      state = this.#createTurnState(targetTurn);
      this.sessionStates.set(session, state);
    }
    return state;
  }

  onSessionEvent(session, event) {
    this.activeSession = session;
    if (session && typeof session === 'object' && session.id !== undefined) {
      const existing = this.sessionsById.get(session.id);
      if (!existing || existing.deref() !== session) {
        const ref = new WeakRef(session);
        this.sessionsById.set(session.id, ref);
        this.#sessionFinalizer.register(session, { id: session.id, ref }, ref);
      }
    }
    if (event.type === 'turn/start') {
      const state = this.#createTurnState(event.data.turn);
      this.sessionStates.set(session, state);
      return;
    }
    const state = this.stateFor(session, event.data?.turn);
    if (!state) return;

    if (event.type === 'step/start') {
      state.steps++;
      state.currentStep = event.data.step ?? state.steps;
      if (!state.stepToolCounts.has(state.currentStep)) {
        state.stepToolCounts.set(state.currentStep, 0);
      }
    } else if (event.type === 'assistant/message') {
      state.assistantMessages++;
    } else if (event.type === 'tool/call') {
      state.toolCalls++;
      const stepKey = state.currentStep || 1;
      state.stepToolCounts.set(stepKey, (state.stepToolCounts.get(stepKey) ?? 0) + 1);
    } else if (event.type === 'tool/result') {
      if (event.data?.message?.isError || event.data?.isError) {
        state.failedToolCalls++;
      }
    } else if (event.type === 'user/message') {
      const kind = event.data?.source?.kind;
      if (kind === CONVERGENCE_SOURCE) state.reminders++;
    } else if (event.type === 'turn/end') {
      state.endedAt = performance.now();
      state.turnOutcome = event.data?.reason?.kind ?? 'unknown';
      if (typeof this.config.onTurnSummary === 'function') {
        try {
          const result = this.config.onTurnSummary(this.getSummary(session, state.turn), session);
          // Observe async failures without delaying the turn or changing callback ordering.
          Promise.resolve(result).catch(() => {});
        } catch {
          // Synchronous callback failures are ignored too.
        }
      }
    }
  }

  onSessionDisposed(session) {
    if (session) this.previousHistories.delete(session);
    if (session?.id !== undefined) {
      const ref = this.sessionsById.get(session.id);
      if (ref && ref.deref() === session) {
        this.#sessionFinalizer.unregister(ref);
        this.sessionsById.delete(session.id);
      }
    }
    if (this.activeSession === session) this.activeSession = null;
  }

  wrapStream(options, next) {
    const session = options?.sessionId !== undefined
      ? this.#getSessionById(options.sessionId)
      : this.activeSession;
    const state = session ? this.sessionStates.get(session) : null;
    if (!state) return next();

    if (Array.isArray(options?.messages)) {
      const purpose = auxiliaryPurpose(options.purpose);
      const kind = purpose === null ? 'main' : 'auxiliary';
      // Bound history to the last request of each kind, not a map of arbitrary purpose strings.
      const histories = this.previousHistories.get(session) ?? {};
      const previous = histories[kind];
      const history = options.messages.map(message => this.#digestMessage(message));
      if (previous?.purpose === purpose && previous.provider === options.provider && previous.model === options.model) {
        const stats = state.prefixStats[kind];
        stats.comparisons++;
        if (previous.history.some((msg, idx) => history[idx] !== msg)) stats.changes++;
      }
      histories[kind] = { purpose, provider: options.provider, model: options.model, history };
      this.previousHistories.set(session, histories);
    }

    const attempt = {
      started: performance.now(),
      elapsedMs: null,
      firstTokenMs: null,
      usage: null,
      cacheReadTokens: null,
      cacheWriteTokens: null
    };
    state.streamAttempts.push(attempt);

    const stream = next();
    return (async function* () {
      try {
        for await (const chunk of stream) {
          const isToken = (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')
            ? chunk.text !== ''
            : chunk.type === 'tool-call-delta' && (chunk.name !== undefined || chunk.argumentsDelta !== '');
          if (isToken && attempt.firstTokenMs === null) {
            attempt.firstTokenMs = performance.now() - attempt.started;
          }
          if (chunk.type === 'usage') {
            attempt.usage = chunk.usage;
            // Counts are snapshots, not deltas. An omitted field does not overwrite an observation.
            for (const key of ['cacheReadTokens', 'cacheWriteTokens']) {
              const count = chunk.usage?.[key];
              if (Number.isFinite(count) && count >= 0) attempt[key] = count;
            }
          }
          yield chunk;
        }
      } finally {
        attempt.elapsedMs = performance.now() - attempt.started;
      }
    })();
  }

  getSummary(session, turn) {
    const targetSession = session ?? this.activeSession;
    const state = this.sessionStates.get(targetSession);
    if (!state || (turn != null && state.turn !== turn)) {
      return {
        turn: turn ?? 0,
        steps: 0,
        modelRequests: 0,
        toolCalls: 0,
        toolBatches: 0,
        maxBatchSize: 0,
        parallelismRatio: 0,
        failedToolCalls: 0,
        reminders: 0,
        prefixChanges: 0,
        prefixStats: emptyPrefixStats(),
        wallClockMs: 0,
        modelStreamMs: 0,
        firstTokenMs: { n: 0, p50: null, p95: null },
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null },
        cacheUsageCoverage: { streamAttempts: 0, readReported: 0, writeReported: 0 },
        cacheReadGaps: { noUsage: 0, missingCounter: 0 },
        turnOutcome: null,
        runtimePolicy: null,
        fileMutationPolicy: null,
        editRecovery: null,
        readGuard: null,
        convergenceGuidance: null
      };
    }

    const batchCounts = [...state.stepToolCounts.values()].filter(count => count > 0);
    const toolBatches = batchCounts.length;
    const maxBatchSize = batchCounts.length > 0 ? Math.max(...batchCounts) : 0;
    const parallelismRatio = toolBatches > 0
      ? Math.round((state.toolCalls / toolBatches) * 100) / 100
      : 0;

    const modelRequests = state.streamAttempts.length > 0
      ? state.streamAttempts.length
      : state.assistantMessages;

    const modelStreamMs = Math.round(
      state.streamAttempts.reduce((sum, item) => sum + (item.elapsedMs ?? 0), 0) * 100
    ) / 100;

    const firstTokens = state.streamAttempts
      .map(item => item.firstTokenMs)
      .filter(Number.isFinite)
      .sort((a, b) => a - b);

    const sumUsage = key => state.streamAttempts.reduce((sum, item) => sum + (item.usage?.[key] ?? 0), 0);
    const cacheUsageCoverage = { streamAttempts: state.streamAttempts.length, readReported: 0, writeReported: 0 };
    const cacheReadGaps = { noUsage: 0, missingCounter: 0 };
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    for (const attempt of state.streamAttempts) {
      if (attempt.cacheReadTokens !== null) {
        cacheUsageCoverage.readReported++;
        cacheReadTokens += attempt.cacheReadTokens;
      } else if (attempt.usage == null) cacheReadGaps.noUsage++;
      else cacheReadGaps.missingCounter++;
      if (attempt.cacheWriteTokens !== null) {
        cacheUsageCoverage.writeReported++;
        cacheWriteTokens += attempt.cacheWriteTokens;
      }
    }
    const endMark = state.endedAt ?? performance.now();
    const wallClockMs = Math.round(Math.max(0, endMark - state.startedAt) * 100) / 100;

    return {
      turn: state.turn,
      steps: state.steps,
      modelRequests,
      toolCalls: state.toolCalls,
      toolBatches,
      maxBatchSize,
      parallelismRatio,
      failedToolCalls: state.failedToolCalls,
      reminders: state.reminders,
      prefixChanges: state.prefixStats.main.changes,
      prefixStats: { main: { ...state.prefixStats.main }, auxiliary: { ...state.prefixStats.auxiliary } },
      wallClockMs,
      modelStreamMs,
      firstTokenMs: {
        n: firstTokens.length,
        p50: computeQuantile(firstTokens, 0.5),
        p95: computeQuantile(firstTokens, 0.95)
      },
      usage: {
        inputTokens: sumUsage('inputTokens'),
        outputTokens: sumUsage('outputTokens'),
        cacheReadTokens: cacheUsageCoverage.readReported > 0 ? cacheReadTokens : null,
        cacheWriteTokens: cacheUsageCoverage.writeReported > 0 ? cacheWriteTokens : null
      },
      cacheUsageCoverage,
      cacheReadGaps,
      turnOutcome: state.turnOutcome,
      runtimePolicy: this.#getService('runtimePolicy')?.getSummary(targetSession, state.turn) ?? null,
      fileMutationPolicy: this.#getService('fileMutationPolicy')?.getSummary(targetSession, state.turn) ?? null,
      editRecovery: this.#getService('editRecovery')?.getStats(targetSession) ?? null,
      readGuard: this.#getService('readGuard')?.getStats(targetSession) ?? null,
      convergenceGuidance: this.#getService('convergenceGuidance')?.getSummary(targetSession, state.turn) ?? null
    };
  }
}

export function applyTelemetry(ctx, rawConfig = {}) {
  const config = TelemetryConfig(rawConfig);
  if (!config.enabled) return null;

  const manager = new AgentTelemetryManager(ctx, config);
  if (config.cacheDiagnosticsPath || config.repairMalformedSse) {
    const warn = reason => { try { ctx.logger?.warn?.(`Cache diagnostics disabled: ${reason}`); } catch {} };
    const install = path => {
      const diagnostics = new CacheDiagnostics(path, { onStop: warn, repairMalformedSse: config.repairMalformedSse });
      ctx.on('llm/stream', (options, next) => diagnostics.wrap(options?.sessionId, next, options?.purpose));
      ctx.on('dispose', () => diagnostics.dispose());
    };
    try {
      install(config.cacheDiagnosticsPath || undefined);
    } catch {
      warn('initialization-failed');
      if (config.cacheDiagnosticsPath && config.repairMalformedSse) install(undefined);
    }
  }

  ctx.on('session/event', (session, event) => {
    manager.onSessionEvent(session, event);
  });
  ctx.on('session/disposed', session => {
    manager.onSessionDisposed(session);
  });

  if (config.trackStreams) {
    ctx.on('llm/stream', (options, next) => manager.wrapStream(options, next));
  }

  return manager;
}

export const name = 'agent-optimizer-telemetry';
export const Config = TelemetryConfig;
export function apply(ctx, config = {}) {
  const manager = applyTelemetry(ctx, config);
  if (manager) ctx.provide('agentTelemetry', manager);
}
export default { name, Config, apply };
