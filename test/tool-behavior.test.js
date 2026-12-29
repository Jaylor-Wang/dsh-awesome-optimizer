import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyToolBehavior, progressIdentity } from '../src/tool-behavior.js';
import { call, createTestRuntime } from './support/runtime.js';

test('behavior classifies native tools and uses a conservative shell grammar', () => {
  const shell = command => classifyToolBehavior('bash', { command });
  assert.equal(classifyToolBehavior('apply_patch').kind, 'mutation');
  assert.equal(classifyToolBehavior('read').mayMutate, false);
  assert.equal(shell("ast-grep run -l ts -p 'foo($X)' src/").mayMutate, false);
  assert.equal(shell('ast-grep outline --view=digest "src/my file.ts"').kind, 'exploration');
  assert.deepEqual(shell('npm run typecheck'), { kind: 'verification', mayMutate: true });
  for (const command of [
    'ast-grep run -p foo -r bar -U src/', 'ast-grep run -p foo --update-all src/',
    'ast-grep outline src/ > file', 'ast-grep outline src/ && touch file', 'ast-grep outline src/ | other',
    'ast-grep outline "$(touch file)"', 'ast-grep outline src/\nnext', 'ast-grep outline --config rules.yml',
    'env PATH=custom ast-grep outline src/', 'ast-grep run --pattern -U src/', 'ast-grep outline --whatever src/'
  ]) assert.deepEqual(shell(command), { kind: 'unknown', mayMutate: true }, command);
});

test('progress keys normalize default offsets and Windows aliases while retaining ranges and host', () => {
  const cwd = 'C:/Repo';
  const input = { file_path: 'src/A.ts', limit: 40 };
  const key = progressIdentity('read', input, cwd);
  assert.equal(key, progressIdentity('read', { limit: 40, offset: 1, file_path: 'c:\\repo\\src\\a.ts' }, cwd));
  assert.notEqual(key, progressIdentity('read', { ...input, offset: 41 }, cwd));
  assert.notEqual(key, progressIdentity('read', input, cwd, 'other-host'));
});

test('runtime policy keeps failed invocation history across read-only shell exploration', async () => {
  const missing = id => call(id, 'read', { file_path: 'missing.txt' });
  const host = await createTestRuntime({
    script: [[missing('a')], [call('b', 'bash', { command: 'ast-grep outline src/' })],
      [missing('c')], [missing('d')], [{ type: 'text', text: 'Done.' }]]
  });
  try {
    await host.run();
    assert.equal(host.calls.filter(tool => tool.name === 'read').length, 2);
    assert.equal(host.runtimePolicy.getSummary(host.agent.session).policyDenials, 1);
  } finally {
    await host.dispose();
  }
});
