import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function benchmark(model) {
  return spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/benchmark-tasks.mjs', import.meta.url)),
    '--adapter', fileURLToPath(new URL('./support/benchmark-adapter.js', import.meta.url)),
    '--provider', 'local-fixture', '--model', model, '--repeats', '1'], { encoding: 'utf8', timeout: 5000 });
}

test('invalid external adapters cannot produce a scripted report labeled live', () => {
  for (const model of ['empty', 'incomplete']) {
    const result = benchmark(model);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /createAdapter must return a DSH adapter/);
    assert.equal(result.stdout, '');
  }
});

test('both benchmark arms use the supplied adapter and its reported usage', () => {
  const result = benchmark('constant');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, 'live');
  assert.deepEqual(report.model, { provider: 'local-fixture', model: 'constant' });
  for (const arm of [report.baseline, report.candidate]) {
    assert.equal(arm.total, 4);
    assert.equal(arm.successes, 1); // Only the region task accepts the constant answer.
    assert.deepEqual(arm.inputTokens, { samples: 4, mean: 17 });
    assert.deepEqual(arm.outputTokens, { samples: 4, mean: 3 });
    assert.equal(arm.toolExecutions.mean, 0);
  }
});
