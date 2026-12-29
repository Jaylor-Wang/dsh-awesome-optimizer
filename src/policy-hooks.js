import { getFsService } from './fs-preflight.js';

export function service(ctx, key) {
  try { return ctx.get?.(key); } catch { return undefined; }
}

// The bundle and standalone plugins use the same event wiring. The bundle
// runs both policies in one chain, with cheap runtime denials first.
export function attachPolicies(ctx, runtime, mutation) {
  const active = [runtime, mutation].filter(Boolean);
  if (!active.length) return;

  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/start') {
      runtime?.onStepStart(session, event.data.turn, event.data.step);
      return;
    }
    for (const manager of active) {
      if (event.type === 'turn/start') {
        manager.workingDirectory ??= service(ctx, 'workingDirectory');
        manager.onTurnStart(session, event.data.turn);
      } else if (event.type === 'turn/end') manager.onTurnEnd(session);
      else if (event.type === 'workspace-root/change') manager.onCwdChange(session, event.data.host?.cwd ?? event.data.cwd);
    }
  });

  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session;
    if (!session) return next();
    if (runtime) {
      runtime.workingDirectory ??= service(ctx, 'workingDirectory');
      const decision = runtime.evaluatePreExecute(session, exec);
      if (decision.kind === 'deny') return decision;
    }
    if (mutation && exec.host === undefined && exec.name === 'write') {
      mutation.workingDirectory ??= service(ctx, 'workingDirectory');
      const decision = await mutation.evaluateToolExecution(session, exec, service(ctx, 'tools'), getFsService(ctx));
      if (!decision.allowed) {
        const { code, reason, nextAction, retryable } = decision;
        return { kind: 'deny', reason: JSON.stringify({ code, reason, nextAction, retryable }) };
      }
    }
    return next();
  });

  ctx.on('tools/result', (exec, result) => {
    const session = exec.agent?.session;
    if (!session) return;
    runtime?.recordExecution(session, exec, result);
    mutation?.recordResult(session, exec, result);
  });
}
