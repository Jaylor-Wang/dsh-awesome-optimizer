import { symbols } from '@deepseek-ai/cordis';

const resolvers = new WeakMap();
const observers = new WeakMap();

// rc.3 evaluates registration conditions independently. Apply dependency gates
// to the resolved view shared by prompt assembly and the execution pipeline.
export function requireStepTool(ctx, definition, isDependencyAdmitted) {
  const tools = ctx.tools;
  const service = tools[symbols.original] ?? tools;
  if (typeof service.resolve !== 'function') return;

  ctx.effect(() => {
    let entry = resolvers.get(service);
    if (!entry) {
      const descriptor = Object.getOwnPropertyDescriptor(service, 'resolve');
      const resolve = service.resolve;
      const rules = new Map();
      async function resolveWithDependencies(context) {
        const stepTools = await resolve.call(this, context);
        if (rules.size === 0) return stepTools;
        const initial = stepTools.view(context.agent);
        const gates = [...rules].filter(([tool]) => initial.get(tool.name) === tool)
          .map(([tool, allows]) => ({ tool, allows, admitted: allows(initial, context.agent) }));
        if (gates.length === 0) return stepTools;
        return Object.freeze({
          dispose: () => stepTools.dispose(),
          view(scope) {
            const admitted = stepTools.view(scope);
            let filtered;
            for (const gate of gates) {
              if (admitted.get(gate.tool.name) !== gate.tool) continue;
              if (gate.admitted && gate.allows(admitted, scope)) continue;
              filtered ??= new Map(admitted);
              filtered.delete(gate.tool.name);
            }
            return filtered ?? admitted;
          }
        });
      }
      service.resolve = resolveWithDependencies;
      entry = { descriptor, resolveWithDependencies, rules };
      resolvers.set(service, entry);
    }
    entry.rules.set(definition, isDependencyAdmitted);
    return () => {
      entry.rules.delete(definition);
      if (entry.rules.size !== 0) return;
      resolvers.delete(service);
      if (service.resolve !== entry.resolveWithDependencies) return;
      if (entry.descriptor) Object.defineProperty(service, 'resolve', entry.descriptor);
      else delete service.resolve;
    };
  });
}

// rc.3 supplies the resolved set during assembly, before the pre-step waterfall.
// Key by agent and signal and clear the snapshot once the proposal commits or ends.
export function observeStepTools(ctx) {
  const existing = observers.get(ctx);
  if (existing) return existing;

  const steps = new WeakMap();
  const get = (agent, signal) => {
    const step = steps.get(agent.session);
    return step?.agent === agent && step.signal === signal ? step.toolSet : undefined;
  };
  ctx.on('system-prompt/assemble', (_assembly, { agent, signal, toolSet }, next) => {
    if (agent?.session && signal && toolSet) steps.set(agent.session, { agent, signal, toolSet });
    return next();
  }, { prepend: true });
  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/start' || event.type === 'turn/end') steps.delete(session);
  });
  observers.set(ctx, get);
  return get;
}
