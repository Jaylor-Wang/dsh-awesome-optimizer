import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTestRuntime } from './support/runtime.js';
import {
  CUSTOM_PROMPT_SECTION,
  CustomPromptManager,
  detectPythonEnv,
  resetPythonCacheForTesting,
  formatEnvironmentFacts
} from '../src/index.js';
import { resolveDshHome, resolveGlobalPath } from '../src/custom-prompt.js';

function extractPromptText(request) {
  if (!request) return '';
  return request.messages
    .flatMap(m => m.content)
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n');
}

test('customPrompt resolves DSH_HOME like the host for blank, home-relative and relative paths', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), path.join(os.homedir(), '.dsh'));
  assert.equal(resolveDshHome({ DSH_HOME: '~' }), os.homedir());
  assert.equal(resolveDshHome({ DSH_HOME: '~/.custom-dsh' }), path.join(os.homedir(), '.custom-dsh'));
  assert.equal(resolveGlobalPath(undefined, { DSH_HOME: './custom-dsh' }), path.resolve('custom-dsh', 'SYSTEM.md'));
});

test('customPrompt loads global and workspace SYSTEM.md and injects into system prompt', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-prompt-test-'));
  const globalDshDir = path.join(tempDir, 'global-dsh');
  const wsDir = path.join(tempDir, 'workspace');
  const wsDshDir = path.join(wsDir, '.dsh');

  fs.mkdirSync(globalDshDir, { recursive: true });
  fs.mkdirSync(wsDshDir, { recursive: true });

  const globalFile = path.join(globalDshDir, 'SYSTEM.md');
  const wsFile = path.join(wsDshDir, 'SYSTEM.md');

  fs.writeFileSync(globalFile, '# Global Developer Instructions\nAlways follow clean code.', 'utf8');
  fs.writeFileSync(wsFile, '# Repository Instructions\nStrictly use ESM format.', 'utf8');

  const host = await createTestRuntime({
    workingDirectory: wsDir,
    optimizerConfig: {
      customPrompt: {
        enabled: true,
        globalFile,
        workspaceFile: '.dsh/SYSTEM.md',
        mergeStrategy: 'concat',
        hotReload: false
      }
    },
    script: [
      [{ type: 'text', text: 'Task finished.' }]
    ]
  });

  try {
    await host.run('Run initial task with custom prompts');

    assert.equal(host.errors.length, 0);
    assert.equal(host.requests.length, 1);

    // Verify system prompt in the request
    const systemPromptText = extractPromptText(host.requests[0]);

    // Suffix retains the host persona alongside both custom prompts.
    assert.match(systemPromptText, /Complete the task accurately\./);
    assert.match(systemPromptText, /Global Developer Instructions/);
    assert.match(systemPromptText, /Always follow clean code/);
    assert.match(systemPromptText, /Repository Instructions/);
    assert.match(systemPromptText, /Strictly use ESM format/);
    assert.doesNotMatch(systemPromptText, /Host Environment & Tooling Facts/);
  } finally {
    await host.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('customPrompt keeps global rules but does not read the local checkout for a remote session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-prompt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const globalFile = path.join(root, 'global.md');
  fs.writeFileSync(globalFile, 'GLOBAL_REMOTE_RULE');
  fs.writeFileSync(path.join(root, 'SYSTEM.md'), 'LOCAL_CHECKOUT_RULE');
  const host = await createTestRuntime({
    workingDirectory: root,
    executionHost: { id: 'remote-test', cwd: '/remote/project' },
    optimizerConfig: { customPrompt: { globalFile, injectEnvironmentFacts: true, hotReload: false } }
  });
  try {
    await host.run();
    const prompt = extractPromptText(host.requests[0]);
    assert.match(prompt, /GLOBAL_REMOTE_RULE/);
    assert.doesNotMatch(prompt, /LOCAL_CHECKOUT_RULE|Host Environment & Tooling Facts/);
    assert.equal(host.ctx.get('customPrompt').cachedWorkspace.size, 0);
  } finally { await host.dispose(); }
});

test('customPrompt supports workspace-override merge strategy', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-override-test-'));
  const globalFile = path.join(tempDir, 'global-SYSTEM.md');
  const wsDir = path.join(tempDir, 'project');
  const wsFile = path.join(wsDir, 'SYSTEM.md');

  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(globalFile, 'GLOBAL_PROMPT_CONTENT', 'utf8');
  fs.writeFileSync(wsFile, 'WORKSPACE_OVERRIDE_PROMPT', 'utf8');

  const host = await createTestRuntime({
    workingDirectory: wsDir,
    optimizerConfig: {
      customPrompt: {
        enabled: true,
        globalFile,
        workspaceFile: 'SYSTEM.md',
        mergeStrategy: 'workspace-override',
        hotReload: false
      }
    },
    script: [
      [{ type: 'text', text: 'Done.' }]
    ]
  });

  try {
    await host.run('Check override');

    const systemPromptText = extractPromptText(host.requests[0]);

    // Workspace override must be present, global should be skipped
    assert.match(systemPromptText, /WORKSPACE_OVERRIDE_PROMPT/);
    assert.doesNotMatch(systemPromptText, /GLOBAL_PROMPT_CONTENT/);
  } finally {
    await host.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('customPrompt hot-reloads file changes reactively without restart', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-hotreload-test-'));
  const globalFile = path.join(tempDir, 'SYSTEM.md');
  fs.writeFileSync(globalFile, 'INITIAL_HOTRELOAD_PROMPT', 'utf8');

  const host = await createTestRuntime({
    optimizerConfig: {
      customPrompt: {
        enabled: true,
        globalFile,
        placement: 'suffix',
        hotReload: true
      }
    },
    script: [
      [{ type: 'text', text: 'Step 1 done.' }],
      [{ type: 'text', text: 'Step 2 done.' }]
    ]
  });

  try {
    // Turn 1: Initial content
    await host.run('Turn 1');
    assert.equal(host.requests.length, 1);
    assert.match(extractPromptText(host.requests[0]), /INITIAL_HOTRELOAD_PROMPT/);

    // Modify SYSTEM.md on disk during runtime
    fs.writeFileSync(globalFile, 'UPDATED_HOTRELOAD_PROMPT_V2', 'utf8');

    // Allow brief time for fs.watch event debounce
    await new Promise(r => setTimeout(r, 120));

    // Turn 2: Should immediately reflect new prompt
    await host.run('Turn 2');
    assert.equal(host.requests.length, 2);
    assert.match(extractPromptText(host.requests[1]), /UPDATED_HOTRELOAD_PROMPT_V2/);
    assert.match(extractPromptText(host.requests[1]), /The latest custom prompt replaces earlier custom prompt text/);
  } finally {
    await host.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('customPrompt injects host environment facts to eliminate exploratory probing', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-env-facts-test-'));
  const globalFile = path.join(tempDir, 'SYSTEM.md');
  fs.writeFileSync(globalFile, '# Refined Directives\nExecute cleanly.', 'utf8');

  const host = await createTestRuntime({
    workingDirectory: tempDir,
    optimizerConfig: {
      customPrompt: {
        enabled: true,
        globalFile,
        placement: 'replace-all',
        injectEnvironmentFacts: true,
        hotReload: false
      }
    },
    script: [
      [{ type: 'text', text: 'Done.' }]
    ]
  });

  try {
    await host.run('Check env facts');
    const systemPromptText = extractPromptText(host.requests[0]);

    assert.match(systemPromptText, /Host Environment & Tooling Facts/);
    assert.match(systemPromptText, /Node\.js/);
    assert.match(systemPromptText, /Standalone CLIs: playwright-cli/);
    assert.match(systemPromptText, /NEVER require\/import as node modules/);
    assert.match(systemPromptText, /playwright-cli blocks "file:" URLs/);
    assert.match(systemPromptText, /NEVER run exploratory probing/);
  } finally {
    await host.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('detectPythonEnv safely detects and caches python or handles missing runtime', () => {
  // 1. Mock detected python
  resetPythonCacheForTesting();
  let calls = 0;
  const mockSpawnSuccess = (bin) => {
    calls++;
    if (bin === 'python') return { status: 0, stdout: 'Python 3.12.2\n' };
    return { status: 1 };
  };
  const py = detectPythonEnv(mockSpawnSuccess);
  assert.deepEqual(py, { bin: 'python', version: 'Python 3.12.2' });
  // Second call should hit memoized cache without invoking spawnSyncFn
  const cached = detectPythonEnv(mockSpawnSuccess);
  assert.equal(cached, py);
  assert.equal(calls, 1);

  const factsWithPy = formatEnvironmentFacts({ version: 'v22.0.0', platform: 'linux', arch: 'x64' }, () => py);
  assert.match(factsWithPy, /Node\.js v22\.0\.0, Python 3\.12\.2 \(python\) on linux \(x64\)\./);
  assert.match(factsWithPy, /remove temporary artifacts directly via bash \(rm -rf\)/);
  assert.doesNotMatch(factsWithPy, /eval_python|eval_node|Persistent evaluation|pre-imports/);

  // 2. Mock missing python
  resetPythonCacheForTesting();
  const mockSpawnFail = () => ({ status: 1 });
  const pyMissing = detectPythonEnv(mockSpawnFail);
  assert.equal(pyMissing, null);

  const factsNoPy = formatEnvironmentFacts({ version: 'v24.0.0', platform: 'win32', arch: 'x64' }, () => null);
  assert.match(factsNoPy, /Node\.js v24\.0\.0 \(Python not detected; use Node\.js for ad-hoc scripts\) on win32 \(x64\)\./);

  // Restore live cache
  resetPythonCacheForTesting();
});

test('customPrompt replace-all strips all non-optimizer sections and honors includeCliFacts=false', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-replace-strip-test-'));
  const globalFile = path.join(tempDir, 'SYSTEM.md');
  fs.writeFileSync(globalFile, 'CUSTOM_CORE_PROMPT', 'utf8');

  const host = await createTestRuntime({
    workingDirectory: tempDir,
    optimizerConfig: {
      customPrompt: {
        enabled: true,
        globalFile,
        placement: 'replace-all',
        injectEnvironmentFacts: true,
        includeCliFacts: false,
        hotReload: false
      }
    },
    configureTools(ctx) {
      ctx.systemPrompt.section({
        name: 'skills:catalog',
        order: 500,
        text: 'STRIPPED_SKILL_CATALOG',
        interpolate: false
      });
      ctx.systemPrompt.section({
        name: 'mcp:servers',
        order: 510,
        text: 'STRIPPED_MCP_SECTION',
        interpolate: false
      });
      ctx.systemPrompt.section({
        name: 'tool:bash',
        order: 1000,
        text: 'STRIPPED_TOOL_SECTION',
        interpolate: false
      });
    },
    script: [[{ type: 'text', text: 'Done.' }]]
  });

  try {
    await host.run('Check replace-all full strip');
    const promptText = extractPromptText(host.requests[0]);
    assert.match(promptText, /CUSTOM_CORE_PROMPT/);
    assert.match(promptText, /Work toward the user's completion criteria/);
    assert.doesNotMatch(promptText, /Complete the task accurately\./);
    assert.doesNotMatch(promptText, /STRIPPED_SKILL_CATALOG/);
    assert.doesNotMatch(promptText, /STRIPPED_MCP_SECTION/);
    assert.doesNotMatch(promptText, /STRIPPED_TOOL_SECTION/);
    assert.doesNotMatch(promptText, /Standalone CLIs: playwright-cli/);
  } finally {
    await host.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('customPrompt hot-reloads workspace .dsh/SYSTEM.md even when .dsh directory is created later', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-deferred-dir-'));
  const globalFile = path.join(tempDir, 'global.md');
  const wsDir = path.join(tempDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(globalFile, 'GLOBAL_BASE', 'utf8');

  const host = await createTestRuntime({
    workingDirectory: wsDir,
    optimizerConfig: {
      customPrompt: {
        enabled: true,
        globalFile,
        workspaceFile: '.dsh/SYSTEM.md',
        placement: 'suffix',
        hotReload: true
      }
    },
    script: [
      [{ type: 'text', text: 'Turn 1' }],
      [{ type: 'text', text: 'Turn 2' }]
    ]
  });

  try {
    await host.run('Turn 1');
    assert.doesNotMatch(extractPromptText(host.requests[0]), /DEFERRED_WS_PROMPT/);

    fs.mkdirSync(path.join(wsDir, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.dsh/SYSTEM.md'), 'DEFERRED_WS_PROMPT', 'utf8');
    await new Promise(r => setTimeout(r, 150));

    await host.run('Turn 2');
    assert.match(extractPromptText(host.requests[1]), /DEFERRED_WS_PROMPT/);
  } finally {
    await host.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('customPrompt honors DSH_HOME for default globalFile, watches all workspace candidates, bounds watched workspaces, and injects env facts without SYSTEM.md', async () => {
  // 1. DSH_HOME respected for default ~/.dsh/SYSTEM.md
  const customHome = path.resolve(os.tmpdir(), 'custom-dsh-home-env');
  assert.equal(
    resolveGlobalPath('~/.dsh/SYSTEM.md', { DSH_HOME: customHome }),
    path.join(customHome, 'SYSTEM.md')
  );

  // 2. Multi-candidate workspace hot-reload (root SYSTEM.md -> .dsh/SYSTEM.md -> delete & recreate .dsh/)
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-multi-cand-'));
  const wsDir = path.join(tempDir, 'ws');
  const ws2Dir = path.join(tempDir, 'ws2');
  const ws3Dir = path.join(tempDir, 'ws3');
  const missingGlobal = path.join(tempDir, 'no-global-SYSTEM.md');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(ws2Dir, { recursive: true });
  fs.mkdirSync(ws3Dir, { recursive: true });

  const manager = new CustomPromptManager({
    globalFile: missingGlobal,
    workspaceFile: '.dsh/SYSTEM.md',
    hotReload: true,
    maxWatchedWorkspaces: 2
  });

  try {
    assert.equal(manager.getWorkspacePrompt(wsDir), '');
    // Create fallback root SYSTEM.md
    fs.writeFileSync(path.join(wsDir, 'SYSTEM.md'), 'ROOT_FALLBACK_V1', 'utf8');
    await new Promise(r => setTimeout(r, 140));
    assert.equal(manager.getWorkspacePrompt(wsDir), 'ROOT_FALLBACK_V1');

    // Create higher-priority .dsh/SYSTEM.md -> must switch automatically
    fs.mkdirSync(path.join(wsDir, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.dsh/SYSTEM.md'), 'DOT_DSH_PRIORITY_V2', 'utf8');
    await new Promise(r => setTimeout(r, 140));
    assert.equal(manager.getWorkspacePrompt(wsDir), 'DOT_DSH_PRIORITY_V2');

    // Delete and recreate .dsh/ -> watcher must recover
    fs.rmSync(path.join(wsDir, '.dsh'), { recursive: true, force: true });
    await new Promise(r => setTimeout(r, 140));
    assert.equal(manager.getWorkspacePrompt(wsDir), 'ROOT_FALLBACK_V1');
    fs.mkdirSync(path.join(wsDir, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.dsh/SYSTEM.md'), 'RECREATED_DSH_V3', 'utf8');
    await new Promise(r => setTimeout(r, 140));
    assert.equal(manager.getWorkspacePrompt(wsDir), 'RECREATED_DSH_V3');

    // 3. maxWatchedWorkspaces=2 evicts oldest workspace cache and watchers
    manager.getWorkspacePrompt(ws2Dir);
    manager.getWorkspacePrompt(ws3Dir);
    assert.equal(manager.cachedWorkspace.size, 2);
    assert.equal(manager.cachedWorkspace.has(wsDir), false);
    assert.equal(manager.workspaceWatchKeys.has(wsDir), false);
  } finally {
    manager.dispose();
  }

  // 4. injectEnvironmentFacts=true works even when no SYSTEM.md exists without stripping official persona
  const host = await createTestRuntime({
    workingDirectory: ws2Dir,
    optimizerConfig: {
      customPrompt: {
        enabled: true,
        globalFile: missingGlobal,
        placement: 'replace-all',
        injectEnvironmentFacts: true,
        hotReload: false
      }
    },
    script: [[{ type: 'text', text: 'Done.' }]]
  });
  try {
    await host.run('Verify env facts without SYSTEM.md');
    const promptText = extractPromptText(host.requests[0]);
    assert.match(promptText, /Complete the task accurately\./);
    assert.match(promptText, /Host Environment & Tooling Facts/);
  } finally {
    await host.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('customPrompt shares watchers safely when workspace and global overlap and normalizes workspace cache keys', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-shared-watcher-'));
  const homeLikeDir = path.join(tempDir, 'home-ws');
  const sharedDshDir = path.join(homeLikeDir, '.dsh');
  const otherWsDir = path.join(tempDir, 'other-ws');
  fs.mkdirSync(sharedDshDir, { recursive: true });
  fs.mkdirSync(otherWsDir, { recursive: true });

  const sharedFile = path.join(sharedDshDir, 'SYSTEM.md');
  fs.writeFileSync(sharedFile, 'SHARED_V1', 'utf8');

  const manager = new CustomPromptManager({
    globalFile: sharedFile,
    workspaceFile: '.dsh/SYSTEM.md',
    hotReload: true,
    maxWatchedWorkspaces: 1
  });

  try {
    // Same path in different slash/casing forms must share one cache entry and watcher
    assert.equal(manager.getGlobalPrompt(), 'SHARED_V1');
    assert.equal(manager.getWorkspacePrompt(homeLikeDir), 'SHARED_V1');
    const altForm = process.platform === 'win32'
      ? `${homeLikeDir.toUpperCase().replace(/\\/g, '/')}/`
      : `${homeLikeDir}/`;
    assert.equal(manager.getWorkspacePrompt(altForm), 'SHARED_V1');
    assert.equal(manager.cachedWorkspace.size, 1);

    // Editing the shared file must refresh BOTH global and workspace caches
    fs.writeFileSync(sharedFile, 'SHARED_V2', 'utf8');
    await new Promise(r => setTimeout(r, 150));
    assert.equal(manager.getGlobalPrompt(), 'SHARED_V2');
    assert.equal(manager.getWorkspacePrompt(homeLikeDir), 'SHARED_V2');

    // Evicting homeLikeDir via LRU must NOT close the shared global watcher
    assert.equal(manager.getWorkspacePrompt(otherWsDir), '');
    assert.equal(manager.cachedWorkspace.size, 1);
    fs.writeFileSync(sharedFile, 'SHARED_V3', 'utf8');
    await new Promise(r => setTimeout(r, 150));
    assert.equal(manager.getGlobalPrompt(), 'SHARED_V3');
  } finally {
    manager.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
