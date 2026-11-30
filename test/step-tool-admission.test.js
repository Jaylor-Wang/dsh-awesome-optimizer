import assert from 'node:assert/strict';
import test from 'node:test';
import { symbols } from '@deepseek-ai/cordis';
import { requireStepTool } from '../src/step-tool-admission.js';
import { createTestRuntime } from './support/runtime.js';

test('step dependency gates never expand the host set and are disposed with their plugin', async () => {
  const host = await createTestRuntime({ optimizerEnabled: false });
  const { ctx, agent } = host;
  const service = ctx.tools[symbols.original];
  const originalResolve = service.resolve;
  const read = ctx.tools.get('read', agent);
  const grep = ctx.tools.get('grep', agent);
  const resolve = () => ctx.tools.resolve({
    agent,
    modelSelection: { provider: 'offline', model: 'scripted' },
    signal: new AbortController().signal
  });
  const fiber = ctx.plugin({
    inject: ['tools'],
    apply(pluginCtx) {
      requireStepTool(pluginCtx, read, tools => tools.has('bash'));
      requireStepTool(pluginCtx, grep, tools => tools.has('bash'));
    }
  });

  try {
    await fiber;
    assert.notEqual(service.resolve, originalResolve);
    const lift = agent.ctx.tools.restrict({ deny: ['bash'] });
    const denied = await resolve();
    try {
      assert.equal(denied.view(agent).has('read'), false);
      assert.equal(denied.view(agent).has('grep'), false);
      lift();
      assert.equal(denied.view(agent).has('read'), false);
      assert.equal(denied.view(agent).has('grep'), false);
    } finally {
      denied.dispose();
    }
    const allowed = await resolve();
    try {
      assert.equal(allowed.view(agent).get('read'), read);
      assert.equal(allowed.view(agent).get('grep'), grep);
      assert.equal(allowed.view({}).size, 0);
      agent.ctx.tools.restrict({ deny: ['bash'] });
      assert.equal(allowed.view(agent).has('read'), false);
      assert.equal(allowed.view(agent).has('grep'), false);
    } finally {
      allowed.dispose();
    }
    assert.equal(allowed.view(agent).size, 0);

    await fiber.dispose();
    assert.equal(service.resolve, originalResolve);
    const restored = await resolve();
    try {
      assert.equal(restored.view(agent).get('read'), read);
      assert.equal(restored.view(agent).get('grep'), grep);
    } finally {
      restored.dispose();
    }
  } finally {
    await host.dispose();
  }
});
