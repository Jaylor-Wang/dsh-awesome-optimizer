import assert from 'node:assert/strict';
import test from 'node:test';
import { symbols } from '@deepseek-ai/cordis';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { requireStepTool } from '../src/step-tool-admission.js';
import { createTestRuntime } from './support/runtime.js';

test('step dependency gates never expand the host set and are disposed with their plugin', async () => {
  const host = await createTestRuntime({ optimizerEnabled: false });
  const { ctx, agent } = host;
  const service = ctx.tools[symbols.original];
  const originalGetAll = service.getAll;
  const read = ctx.tools.get('read', agent);
  const grep = ctx.tools.get('grep', agent);
  const capture = () => ToolStep.capture(ctx.tools, agent);
  const fiber = ctx.plugin({
    inject: ['tools'],
    apply(pluginCtx) {
      requireStepTool(pluginCtx, read, tools => tools.has('bash'));
      requireStepTool(pluginCtx, grep, tools => tools.has('bash'));
    }
  });

  try {
    await fiber;
    assert.notEqual(service.getAll, originalGetAll);
    const lift = agent.ctx.tools.restrict({ deny: ['bash'] });
    const denied = capture();
    assert.equal(denied.declares(read), false);
    assert.equal(denied.declares(grep), false);
    lift();

    const allowed = capture();
    assert.equal(allowed.declares(read), true);
    assert.equal(allowed.declares(grep), true);
    const revoke = agent.ctx.tools.restrict({ deny: ['bash'] });
    const restricted = capture();
    assert.equal(restricted.declares(read), false);
    assert.equal(restricted.declares(grep), false);
    revoke();

    await fiber.dispose();
    assert.equal(service.getAll, originalGetAll);
    const restored = capture();
    assert.equal(restored.declares(read), true);
    assert.equal(restored.declares(grep), true);
  } finally {
    await host.dispose();
  }
});
