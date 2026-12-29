import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply } from '../src/index.js';
import { createTestRuntime, call } from './support/runtime.js';

test('DSH 0.4 native read and edit keep their output while receiving optimizer hints', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-optimizer-native-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = 'sample.ts';
  await fs.writeFile(path.join(root, file), 'export function header() {}\n\texport function target() {}\n');
  const host = await createTestRuntime({
    workingDirectory: root,
    nativeFsConfig: { readLimit: 1 },
    optimizerConfig: { customPrompt: { enabled: false } },
    script: [
      [call('native-read', 'read', { file_path: file })],
      [call('native-edit', 'edit', { file_path: file, old_string: '  export function target() {}', new_string: 'export function changed() {}' })],
      [{ type: 'text', text: 'Done.' }]
    ]
  });
  try {
    await host.run();
    assert.deepEqual(host.errors, []);
    const results = host.events.filter(event => event.type === 'tool/result').map(event => event.data.message);
    assert.equal(results.length, 2);
    assert.equal(results[0].isError, false, JSON.stringify(results[0].content));
    assert.match(results[0].content.map(block => block.text).join('\n'), /Showing lines 1-1[\s\S]*Remaining file outline[\s\S]*L2: export function target[\s\S]*<\/content>/);
    assert.equal(results[1].isError, true);
    assert.match(results[1].content.map(block => block.text).join('\n'), /not found[\s\S]*\[edit-recovery\]/i);
    assert.match(await fs.readFile(path.join(root, file), 'utf8'), /function target/);
  } finally { await host.dispose(); }
});

test('DSH 0.4 execution host bindings prevent local file probes and reset observations on root changes', async () => {
  const handlers = new Map();
  const services = new Map();
  let fsLookups = 0;
  const ctx = {
    get(name) { if (name === 'fs') fsLookups++; return services.get(name); },
    provide(name, value) { services.set(name, value); },
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(handler);
    }
  };
  apply(ctx, { customPrompt: { enabled: false }, convergence: { enabled: false }, telemetry: { enabled: false } });
  fsLookups = 0;
  const session = {};
  const host = { id: 'far', cwd: '/remote/project' };
  const exec = name => ({ name, host, agent: { session }, arguments: { file_path: 'src.js', old_string: 'missing', content: 'data' } });
  const dispatch = async (event, ...args) => {
    const handlersForEvent = handlers.get(event);
    const step = index => handlersForEvent[index]?.(...args, () => step(index + 1)) ?? 'native';
    return step(0);
  };
  assert.equal(await dispatch('tools/post-execute', exec('read'), {
    content: [{ type: 'text', text: '<content>\n1: sample\n(Showing lines 1-1 of 2. Use offset=2 to continue.)\n</content>' }]
  }), 'native');
  assert.equal(await dispatch('tools/post-execute', exec('edit'), {
    isError: true, content: [{ type: 'text', text: 'old_string not found' }]
  }), 'native');
  await dispatch('tools/pre-execute', exec('write'));
  assert.equal(fsLookups, 0);
  const resultHandler = handlers.get('tools/result')[0];
  const mutation = services.get('fileMutationPolicy');
  resultHandler(exec('read'), { isError: false });
  assert.equal(mutation.getSummary(session).observedFiles, 0);
  resultHandler({ ...exec('read'), host: undefined }, { isError: false });
  assert.equal(mutation.getSummary(session).observedFiles, 1);
  const sessionHandlers = handlers.get('session/event');
  for (const listener of sessionHandlers) listener(session, { type: 'workspace-root/change', data: { cwd: '/local/project', host } });
  assert.equal(mutation.getSummary(session).observedFiles, 0);
  for (const listener of sessionHandlers) listener(session, { type: 'workspace-root/change', data: { cwd: '/local/next' } });
});
