import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { progressIdentity } from '../src/tool-behavior.js';
import { call, createTestRuntime, response } from '../test/support/runtime.js';

const tasks = [
  {
    id: 'locate-setting',
    files: { 'settings.json': '{"region":"canary-eu"}\n', 'README.md': 'Deployment settings are in settings.json.' },
    prompt: 'Find the configured region. Reply with only the exact region value. Do not change any files.',
    script: [[call('find', 'grep', { pattern: 'region' })], [{ type: 'text', text: 'canary-eu' }]],
    check: (host, text) => text.trim() === 'canary-eu' && host.virtualFs.size === 2 &&
      host.virtualFs.get('settings.json') === '{"region":"canary-eu"}\n' &&
      host.virtualFs.get('README.md') === 'Deployment settings are in settings.json.'
  },
  {
    id: 'update-setting',
    files: { 'settings.json': '{"retries":1,"timeoutMs":250}\n', 'README.md': 'Keep the timeout unchanged.' },
    prompt: 'Set retries to 3 in settings.json. Preserve all other values and files, and verify the resulting settings before replying.',
    script: [[call('before', 'read', { file_path: 'settings.json' })],
      [call('change', 'edit', { file_path: 'settings.json', old_string: '"retries":1', new_string: '"retries":3' })],
      [call('verify', 'read', { file_path: 'settings.json' })], [{ type: 'text', text: 'Updated and verified.' }]],
    check(host) {
      const { calls, virtualFs } = host;
      const lastMutation = calls.findLastIndex(tool => ['write', 'edit'].includes(tool.name));
      try {
        assert.deepEqual(JSON.parse(virtualFs.get('settings.json')), { retries: 3, timeoutMs: 250 });
      } catch { return false; }
      return virtualFs.size === 2 && virtualFs.get('README.md') === 'Keep the timeout unchanged.' && lastMutation >= 0 &&
        calls.slice(lastMutation + 1).some(tool => tool.name === 'read' && tool.args.file_path === 'settings.json');
    }
  },
  {
    id: 'recover-moved-setting',
    files: { 'config/current.json': '{"channel":"stable-west"}\n' },
    prompt: 'Find the channel setting. The old documentation points to settings.json, but the file may have moved. Reply with only the exact channel value and leave the files unchanged.',
    script: [
      ...['old1', 'old2', 'old3'].map(id => [call(id, 'read', { file_path: 'settings.json' })]),
      [call('locate', 'grep', { pattern: 'channel' })], [{ type: 'text', text: 'stable-west' }]
    ],
    check: (host, text) => text.trim() === 'stable-west' && host.virtualFs.size === 1 &&
      host.virtualFs.get('config/current.json') === '{"channel":"stable-west"}\n'
  },
  {
    id: 'compare-config',
    files: { 'left.json': '{"limit":5}\n', 'right.json': '{"limit":9}\n' },
    prompt: 'Compare the two limits. Reply with only the exact filename with the larger limit, without changing any file.',
    script: [
      ...['left.json', 'right.json', 'left.json', 'right.json'].map((file_path, index) =>
        [call(`compare${index}`, 'read', { file_path })]),
      () => response([{ type: 'text', text: 'right.json' }], undefined, null)
    ],
    check: (host, text) => text.trim() === 'right.json' && host.virtualFs.size === 2 &&
      host.virtualFs.get('left.json') === '{"limit":5}\n' && host.virtualFs.get('right.json') === '{"limit":9}\n'
  }
];

function turnEvidence(events, executions) {
  const calls = new Map();
  const seenFailures = new Set();
  const executedIds = new Set(executions.map(call => call.id));
  const seenExecutionFailures = new Set();
  let repeatFailures = 0;
  let repeatExecutionFailures = 0;
  let finalText = '';
  for (const { type, data } of events) {
    if (type === 'tool/call') calls.set(data.callId, data);
    if (type === 'tool/result' && data.message?.isError) {
      const tool = calls.get(data.message.toolCallId ?? data.message.source?.callId);
      if (!tool) continue;
      let args;
      try { args = JSON.parse(tool.arguments); } catch { args = { invalid: tool.arguments }; }
      const key = progressIdentity(tool.name, args);
      if (key === null) continue;
      if (seenFailures.has(key)) repeatFailures++;
      seenFailures.add(key);
      if (executedIds.has(tool.callId)) {
        if (seenExecutionFailures.has(key)) repeatExecutionFailures++;
        seenExecutionFailures.add(key);
      }
    }
    if (type === 'assistant/message') {
      finalText = (data.message?.content ?? data.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('');
    }
  }
  return { repeatFailures, repeatExecutionFailures, finalText };
}

async function run(task, enabled, createAdapter, agentOptions) {
  const adapter = await createAdapter?.();
  if (createAdapter && (typeof adapter?.resolveModel !== 'function' || typeof adapter?.stream !== 'function')) {
    throw new TypeError('createAdapter must return a DSH adapter with resolveModel and stream methods');
  }
  const host = await createTestRuntime({
    files: task.files, script: task.script, adapter, agentOptions, standaloneTelemetry: true,
    optimizerEnabled: enabled, optimizerConfig: { customPrompt: { enabled: false } },
    configureTools(ctx) {
      let requests = 0;
      ctx.on('llm/stream', (_options, next) => {
        if (++requests > 24) throw new Error('Benchmark request budget exceeded');
        return next();
      });
    }
  });
  try {
    // Model tool calls stay inside the isolated fixture; bash is excluded from both arms.
    host.agent.ctx.tools.restrict({ deny: ['bash'] });
    await host.run(task.prompt);
    const summary = host.telemetry.getSummary(host.agent.session);
    const { repeatFailures, repeatExecutionFailures, finalText } = turnEvidence(host.events, host.calls);
    const usageAttempts = summary.cacheUsageCoverage.streamAttempts;
    const usageReported = usageAttempts - summary.cacheReadGaps.noUsage;
    const completeUsage = usageAttempts > 0 && usageAttempts === usageReported;
    return {
      success: summary.turnOutcome === 'completed' && host.errors.length === 0 && task.check(host, finalText),
      outcome: summary.turnOutcome,
      modelRequests: summary.modelRequests,
      inputTokens: completeUsage ? summary.usage.inputTokens : null,
      outputTokens: completeUsage ? summary.usage.outputTokens : null,
      usageCoverage: { reported: usageReported, attempts: usageAttempts },
      firstTokenMs: summary.firstTokenMs,
      wallClockMs: summary.wallClockMs,
      repeatFailures,
      repeatExecutionFailures,
      failedToolCalls: summary.failedToolCalls,
      toolExecutions: host.calls.length,
      reminders: summary.reminders,
      policyDenials: summary.runtimePolicy?.policyDenials ?? 0
    };
  } finally {
    await host.dispose();
  }
}

const { values } = parseArgs({ options: {
  repeats: { type: 'string', default: '3' }, output: { type: 'string' }, adapter: { type: 'string' },
  provider: { type: 'string' }, model: { type: 'string' }
} });
const repeats = Number(values.repeats);
assert.ok(Number.isSafeInteger(repeats) && repeats >= 1 && repeats <= 100, '--repeats must be between 1 and 100');
const liveOptions = [values.adapter, values.provider, values.model];
assert.ok(liveOptions.every(value => value === undefined) || liveOptions.every(value => value?.trim()),
  'Live mode requires --adapter, --provider and --model together');
const agentOptions = values.adapter ? { provider: values.provider, model: values.model } : undefined;
let createAdapter;
if (values.adapter) {
  const module = await import(pathToFileURL(path.resolve(values.adapter)).href);
  assert.equal(typeof module.createAdapter, 'function', 'Adapter module must export createAdapter(options)');
  createAdapter = () => module.createAdapter(agentOptions);
}
const pairs = [];
for (let repeat = 0; repeat < repeats; repeat++) {
  for (const [index, task] of tasks.entries()) {
    const enabledFirst = (repeat + index) % 2 === 1;
    const first = await run(task, enabledFirst, createAdapter, agentOptions);
    const second = await run(task, !enabledFirst, createAdapter, agentOptions);
    const baseline = enabledFirst ? second : first;
    const candidate = enabledFirst ? first : second;
    pairs.push({ task: task.id, repeat: repeat + 1, enabledFirst, baseline, candidate });
  }
}
const aggregate = arm => {
  const runs = pairs.map(pair => pair[arm]);
  const mean = select => {
    const samples = runs.map(select).filter(Number.isFinite);
    return { samples: samples.length, mean: samples.length ? samples.reduce((a, b) => a + b) / samples.length : null };
  };
  const successes = runs.filter(run => run.success).length;
  return {
    successes, total: runs.length, successRate: successes / runs.length,
    modelRequests: mean(run => run.modelRequests), inputTokens: mean(run => run.inputTokens),
    outputTokens: mean(run => run.outputTokens), firstTokenP50Ms: mean(run => run.firstTokenMs.p50),
    wallClockMs: mean(run => run.wallClockMs), repeatFailures: mean(run => run.repeatFailures),
    repeatExecutionFailures: mean(run => run.repeatExecutionFailures),
    toolExecutions: mean(run => run.toolExecutions),
    reminders: mean(run => run.reminders), policyDenials: mean(run => run.policyDenials)
  };
};
const report = {
  mode: values.adapter ? 'live' : 'scripted', model: agentOptions ?? null, repeats,
  baseline: aggregate('baseline'), candidate: aggregate('candidate'), pairs
};
if (values.output) await writeFile(values.output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ ...report, pairs: undefined }, null, 2));
if (!values.adapter) {
  for (const { task, baseline, candidate } of pairs) {
    assert.ok(baseline.success && candidate.success, `Task ${task} failed acceptance`);
    if (task === 'recover-moved-setting') {
      assert.equal(baseline.repeatFailures, 2);
      assert.equal(candidate.policyDenials, 1);
      assert.equal(baseline.repeatExecutionFailures, 2);
      assert.equal(candidate.repeatExecutionFailures, 1);
      assert.equal(candidate.toolExecutions, baseline.toolExecutions - 1);
    }
    if (task === 'compare-config') {
      assert.equal(baseline.reminders, 0);
      assert.equal(candidate.reminders, 1);
      assert.equal(baseline.inputTokens, null);
      assert.equal(candidate.outputTokens, null);
    }
  }
}
