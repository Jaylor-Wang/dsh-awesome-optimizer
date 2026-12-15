import { symbols } from '@deepseek-ai/cordis';

const registries = new WeakMap();
const observers = new WeakMap();

export function getStepTool(tools, name, agent, toolStep) {
  const definition = tools?.get?.(name, agent);
  return definition !== undefined && (toolStep?.declares(definition) ?? true) ? definition : undefined;
}

// Apply dependency gates to prompt declarations and execution on rc.1 roots.
export function requireStepTool(ctx, definition, isDependencyAdmitted) {
  const tools = ctx.tools;
  const service = tools[symbols.original] ?? tools;
  if (typeof service.get !== 'function' || typeof service.getAll !== 'function') return;
  const install = () => {
    let entry = registries.get(service);
    if (!entry) {
      const getDescriptor = Object.getOwnPropertyDescriptor(service, 'get');
      const getAllDescriptor = Object.getOwnPropertyDescriptor(service, 'getAll');
      const get = service.get;
      const getAll = service.getAll;
      const rules = new Map();
      const rawView = scope => ({
        get: name => get.call(service, name, scope),
        has: name => get.call(service, name, scope) !== undefined
      });
      const allowed = (candidate, scope) => {
        const rule = rules.get(candidate);
        if (!rule) return true;
        try { return rule(rawView(scope), scope) === true; } catch { return false; }
      };
      function getWithDependencies(name, scope) {
        const candidate = get.call(this, name, scope);
        return candidate !== undefined && allowed(candidate, scope) ? candidate : undefined;
      }
      function getAllWithDependencies(scope) {
        return getAll.call(this, scope).filter(candidate => allowed(candidate, scope));
      }
      service.get = getWithDependencies;
      service.getAll = getAllWithDependencies;
      entry = { getDescriptor, getAllDescriptor, getWithDependencies, getAllWithDependencies, rules };
      registries.set(service, entry);
    }
    entry.rules.set(definition, isDependencyAdmitted);
    return () => {
      entry.rules.delete(definition);
      if (entry.rules.size !== 0) return;
      registries.delete(service);
      if (service.get === entry.getWithDependencies) {
        if (entry.getDescriptor) Object.defineProperty(service, 'get', entry.getDescriptor);
        else delete service.get;
      }
      if (service.getAll === entry.getAllWithDependencies) {
        if (entry.getAllDescriptor) Object.defineProperty(service, 'getAll', entry.getAllDescriptor);
        else delete service.getAll;
      }
    };
  };
  const cleanup = typeof ctx.effect === 'function' ? ctx.effect(install) : install();
  if (typeof tools.guard === 'function') {
    const guardCleanup = tools.guard(exec => {
      if (exec.name !== definition.name || exec.definition !== definition) return undefined;
      return isDependencyAdmitted(rawAdmissionView(tools, exec.agent, exec.toolStep), exec.agent)
        ? undefined
        : `tool "${definition.name}" is unavailable because a required tool is not admitted for this step`;
    });
    if (typeof ctx.effect === 'function') ctx.effect(() => guardCleanup);
    else return () => { cleanup?.(); guardCleanup(); };
  }
  return cleanup;
}

function rawAdmissionView(tools, agent, toolStep) {
  return {
    get: name => {
      const candidate = tools?.get?.(name, agent);
      return candidate !== undefined && (toolStep?.declares(candidate) ?? true) ? candidate : undefined;
    },
    has: name => {
      const candidate = tools?.get?.(name, agent);
      return candidate !== undefined && (toolStep?.declares(candidate) ?? true);
    }
  };
}

// rc.3 supplies the resolved set during assembly, before the pre-step waterfall.
// Key by agent and signal and clear the snapshot once the proposal commits or ends.
export function observeStepTools(ctx) {
  const existing = observers.get(ctx);
  if (existing) return existing;

  const steps = new WeakMap();
  const get = (agent, signal) => {
    const step = steps.get(agent.session);
    return step?.agent === agent && step.signal === signal ? step.toolStep : undefined;
  };
  ctx.on('system-prompt/assemble', (_assembly, { agent, signal, toolStep }, next) => {
    if (agent?.session && signal && toolStep) steps.set(agent.session, { agent, signal, toolStep });
    return next();
  }, { prepend: true });
  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/start' || event.type === 'turn/end') steps.delete(session);
  });
  observers.set(ctx, get);
  return get;
}
