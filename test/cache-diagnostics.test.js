import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyTelemetry } from '../src/telemetry.js';
import { CacheDiagnostics } from '../src/cache-diagnostics.js';

function rotationFixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'optimizer-rotation-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^optimizer-rotation-/);
    rmSync(dir, { recursive: true });
  });
  return path.join(dir, 'cache.jsonl');
}

test('diagnostics rotate in enqueue order at the UTF-8 byte limit and keep just one archive', async t => {
  const file = rotationFixture(t);
  const bytes = Buffer.byteLength(JSON.stringify({ time: new Date().toISOString(), value: '中1' }) + '\n');
  const observer = new CacheDiagnostics(file, { maxBytes: bytes * 2 });
  for (let n = 1; n <= 6; n++) observer.emit({ value: `中${n}` });
  await observer.dispose();
  assert.equal(observer.stopped, false);
  assert.equal(observer.queuedBytes, 0);
  const values = f => readFileSync(f, 'utf8').trim().split('\n').map(line => JSON.parse(line).value);
  assert.deepEqual(values(`${file}.1`), ['中3', '中4']);
  assert.deepEqual(values(file), ['中5', '中6']);
  assert.equal(statSync(file).size, bytes * 2);
  assert.deepEqual(readdirSync(path.dirname(file)).sort(), ['cache.jsonl', 'cache.jsonl.1']);

  const restarted = new CacheDiagnostics(file, { maxBytes: bytes * 2 });
  restarted.emit({ value: '中7' });
  await restarted.dispose();
  assert.deepEqual(values(`${file}.1`), ['中5', '中6']);
  assert.deepEqual(values(file), ['中7']);
});

test('rotation failure warns once and preserves the active log', async t => {
  const file = rotationFixture(t);
  const original = 'x'.repeat(100);
  writeFileSync(file, original);
  mkdirSync(`${file}.1`);
  const warnings = [];
  const observer = new CacheDiagnostics(file, { maxBytes: 100, onStop: reason => warnings.push(reason) });
  observer.emit({ type: 'one' });
  observer.emit({ type: 'two' });
  await observer.dispose();
  assert.deepEqual(warnings, ['rotation-failed']);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(observer.queuedBytes, 0);
});

test('telemetry installs the opt-in observer and persists redacted JSON diagnostics', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'optimizer-cache-test-'));
  const file = path.join(directory, 'capture.jsonl');
  const saved = globalThis.fetch;
  const hooks = new Map();
  const ctx = { on(name, fn) { const list = hooks.get(name) ?? []; list.push(fn); hooks.set(name, list); } };
  globalThis.fetch = async () => new Response(JSON.stringify({ usage: { prompt_tokens: 10, cached_tokens: 0 }, content: 'PRIVATE' }), { headers: { 'content-type': 'application/json' } });
  const fake = globalThis.fetch;
  try {
    applyTelemetry(ctx, { trackStreams: false, cacheDiagnosticsPath: file });
    const middleware = hooks.get('llm/stream')[0];
    for await (const chunk of middleware({ sessionId: 'local-test' }, async function* () {
      const response = await fetch(endpoint, { body: JSON.stringify({ model: 'model', messages }) });
      yield await response.json();
    })) assert.equal(chunk.usage.cached_tokens, 0);
    for (const dispose of hooks.get('dispose') ?? []) await dispose();
    const records = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(records.map(r => r.type), ['request', 'response', 'usage', 'complete']);
    assert.equal(records[2].usage.cached_tokens, 0);
    assert.equal(JSON.stringify(records).includes('PRIVATE'), false);
  } finally {
    for (const dispose of hooks.get('dispose') ?? []) dispose();
    assert.equal(globalThis.fetch, fake);
    globalThis.fetch = saved;
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(directory).startsWith('optimizer-cache-test-'));
    rmSync(directory, { recursive: true });
  }
});

const endpoint = 'https://example.invalid/v1/chat/completions';

test('HTTP diagnostics forward original SSE chunks by default and repair can run without a log', async t => {
  const file = rotationFixture(t);
  const saved = globalThis.fetch;
  const first = 'data: {"choices":[]}\n';
  const last = 'data: [DONE]\n\n';
  const encoder = new TextEncoder();
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(first));
      controller.enqueue(encoder.encode(last));
      controller.close();
    }
  }), { headers: { 'content-type': 'text/event-stream' } });
  try {
    for (const config of [
      { cacheDiagnosticsPath: file },
      { repairMalformedSse: true },
      { repairMalformedSse: true, cacheDiagnosticsPath: 'relative.jsonl' }
    ]) {
      const hooks = new Map();
      applyTelemetry({ on: (event, hook) => hooks.set(event, hook) }, { trackStreams: false, ...config });
      try {
        const chunks = [];
        const stream = hooks.get('llm/stream')({ sessionId: 'test' }, async function* () {
          yield await fetch(endpoint, { body: JSON.stringify({ messages, stream: true }) });
        });
        for await (const response of stream) {
          for await (const chunk of response.body) chunks.push(new TextDecoder().decode(chunk));
        }
        if (config.repairMalformedSse) assert.equal(chunks.join(''), first + '\n' + last);
        else assert.deepEqual(chunks, [first, last]);
      } finally {
        await hooks.get('dispose')();
      }
    }
    assert.doesNotMatch(readFileSync(file, 'utf8'), /sse-repair/);
    assert.deepEqual(readdirSync(path.dirname(file)), ['cache.jsonl']);
  } finally {
    globalThis.fetch = saved;
  }
});
const messages = [{ role: 'user', content: 'SECRET PROMPT' }];

test('HTTP zero remains visible when the adapter omits the same counter in the turn summary', async () => {
  const hooks = new Map();
  const ctx = { on(name, fn) { const list = hooks.get(name) ?? []; list.push(fn); hooks.set(name, list); } };
  const directory = mkdtempSync(path.join(os.tmpdir(), 'optimizer-cache-test-'));
  const file = path.join(directory, 'capture.jsonl');
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ usage: {
    prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 }
  } }), { headers: { 'content-type': 'application/json' } });
  const session = { id: 'http-vs-adapter' };
  try {
    const manager = applyTelemetry(ctx, { cacheDiagnosticsPath: file });
    manager.onSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
    const options = { sessionId: session.id, messages };
    const stream = hooks.get('llm/stream').reduceRight((next, hook) => () => hook(options, next), async function* () {
      const response = await fetch(endpoint, { method: 'POST', body: JSON.stringify({ model: 'test', messages }) });
      const { usage } = await response.json();
      yield { type: 'usage', usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens } };
    });
    for await (const _ of stream()) {}
    for (const dispose of hooks.get('dispose') ?? []) await dispose();
    const rawUsage = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).find(r => r.type === 'usage');
    assert.equal(rawUsage.usage.prompt_tokens_details.cached_tokens, 0);
    assert.deepEqual(rawUsage.cacheRead, { status: 'reported', source: 'prompt_tokens_details.cached_tokens', tokens: 0 });
    const summary = manager.getSummary(session);
    assert.equal(summary.usage.inputTokens, 10);
    assert.equal(summary.usage.cacheReadTokens, null);
    assert.deepEqual(summary.cacheReadGaps, { noUsage: 0, missingCounter: 1 });
    assert.deepEqual(summary.cacheUsageCoverage, { streamAttempts: 1, readReported: 0, writeReported: 0 });
  } finally {
    for (const dispose of hooks.get('dispose') ?? []) await dispose();
    globalThis.fetch = savedFetch;
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(directory).startsWith('optimizer-cache-test-'));
    rmSync(directory, { recursive: true });
  }
});

test('HTTP diagnostics separate DSH purposes, keep routes private and report missing usage distinctly', async t => {
  const file = rotationFixture(t);
  const hooks = new Map();
  const ctx = { on(name, fn) { hooks.set(name, fn); } };
  const saved = globalThis.fetch;
  let payload;
  globalThis.fetch = async () => new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
  try {
    applyTelemetry(ctx, { trackStreams: false, cacheDiagnosticsPath: file });
    const run = async (purpose, usage) => {
      payload = { usage };
      const body = JSON.stringify({ model: 'test', messages: purpose ? [{ role: 'user', content: purpose }] : messages });
      for await (const _ of hooks.get('llm/stream')({ sessionId: 'session', purpose }, async function* () {
        yield await (await fetch(endpoint, { body })).json();
      })) {}
    };
    await run(undefined, { prompt_tokens: 10 });
    await run('SECRET-TITLE', undefined);
    await run(undefined, { prompt_cache_hit_tokens: 0 });
    await run('SECRET-SUMMARY', { input_tokens_details: { cached_tokens: 7 } });
    await run('SECRET-TITLE', { cache_read_input_tokens: 3 });
    await run(undefined, { cached_tokens: -1 });
    await hooks.get('dispose')();
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes('SECRET'));
    const rows = text.trim().split('\n').map(JSON.parse);
    const requests = rows.filter(r => r.type === 'request');
    assert.deepEqual(requests.map(r => r.requestKind), ['main', 'auxiliary', 'main', 'auxiliary', 'auxiliary', 'main']);
    assert.deepEqual(requests.map(r => r.prefixStable), [null, null, true, null, true, true]);
    assert.equal(requests[2].previousRequest, requests[0].request);
    assert.equal(requests[4].previousRequest, requests[1].request);
    const counters = rows.filter(r => r.type === 'complete').map(r => r.cacheRead);
    assert.deepEqual(counters.map(r => r.status), ['missing-counter', 'no-usage', 'reported', 'reported', 'reported', 'invalid-counter']);
    assert.deepEqual(counters.map(r => r.tokens), [null, null, 0, 7, 3, null]);
  } finally {
    await hooks.get('dispose')?.();
    globalThis.fetch = saved;
  }
});

test('SSE DONE records the last valid cache observation once even before EOF', async t => {
  const records = [];
  const saved = globalThis.fetch;
  const data = [{ cached_tokens: 1 }, { prompt_tokens_details: { cached_tokens: 12 } }, { prompt_tokens: 100 }]
    .map(usage => `data: ${JSON.stringify({ usage })}\n\n`).join('') + 'data: [DONE]\n\n';
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(data)); }
  }), { headers: { 'content-type': 'text/event-stream' } });
  const diagnostics = new CacheDiagnostics(null, { sink: record => records.push(record) });
  t.after(async () => { await diagnostics.dispose(); globalThis.fetch = saved; });
  const body = JSON.stringify({ messages, stream: true, stream_options: { include_usage: true } });
  for await (const _ of diagnostics.wrap('stream', async function* () {
    const reader = (await fetch(endpoint, { body })).body.getReader();
    yield await reader.read();
    await reader.cancel();
  })) {}
  assert.equal(records[0].includeUsage, true);
  assert.equal(records.filter(r => r.type === 'complete').length, 1);
  assert.equal(records.at(-1).reason, 'done');
  assert.equal(records.at(-1).cacheRead.tokens, 12);
});

test('repair only missing separators between complete chat chunks, across arbitrary byte splits', async t => {
  const saved = globalThis.fetch;
  const records = [];
  let chunks;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  }), { headers: { 'content-type': 'text/event-stream' } });
  const diagnostics = new CacheDiagnostics(null, { repairMalformedSse: true, sink: record => records.push(record) });
  t.after(async () => { await diagnostics.dispose(); globalThis.fetch = saved; });
  const body = JSON.stringify({ messages, stream: true });
  const first = 'data: {"choices":[{"delta":{"role":"assistant"}}]}';
  const second = 'data: {"choices":[{"delta":{"content":"SECRET 界"}}]}';
  const usage = 'data: {"choices":[],"usage":{"cached_tokens":42}}';
  const done = 'data: [DONE]';
  const run = async (input, expected, width) => {
    records.length = 0;
    const bytes = Buffer.from(input);
    chunks = [];
    for (let i = 0; i < bytes.length; i += width) chunks.push(bytes.subarray(i, i + width));
    for await (const response of diagnostics.wrap('stream', async function* () {
      yield await fetch(endpoint, { body });
    })) assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(expected));
  };
  for (const nl of ['\n', '\r\n', '\r']) {
    const sep = nl + nl;
    const prefix = ': heartbeat' + sep;
    for (const width of [1, 7, 4096]) {
      await run(prefix + first + nl + second + sep + usage + sep + done + sep,
        prefix + [first, second, usage, done, ''].join(sep), width);
      assert.deepEqual(records.filter(r => r.type === 'sse-repair').map(r => r.events), [2]);
      assert.equal(records.at(-1).cacheRead.tokens, 42);
      assert.equal(records.at(-1).captureGap, false);
      assert.equal(records.at(-1).reason, 'done');
      assert.ok(!JSON.stringify(records).includes('SECRET'));
    }
    await run([first, usage, done].join(nl), [first, usage, done].join(sep), 3);
    assert.equal(records.at(-1).reason, 'done');
  }
  for (const input of ['data: {"choices":\ndata: []}\n\n', `${first}\ndata: {broken\n\n`,
    `event: error\n${first}\n${second}\n\n`, `${first}\ndata: {"error":{}}\n\n`, `${first}\n\n${second}\n\n`]) {
    await run(input, input, 2);
    assert.ok(!records.some(r => r.type === 'sse-repair'));
  }
});

test('HTTP diagnostics enforce byte limits per SSE event regardless of chunk boundaries', async () => {
  const saved = globalThis.fetch;
  const encoder = new TextEncoder();
  const max = 1024 * 1024;
  const usage = 'data: {"usage":{"prompt_tokens":17}}\r\n\r\n';
  const event = text => `data: ${JSON.stringify({ text })}\r\n\r\n`;
  const first = event('界'.repeat(200000));
  const oversized = event('界'.repeat(350000));
  const coalesced = encoder.encode(first + first + usage);
  const splitAt = encoder.encode(first).length;
  assert.ok(splitAt < max && coalesced.length > max);
  const over = encoder.encode(oversized + usage);
  assert.ok(oversized.length < max && encoder.encode(oversized).length > max);
  const crOnly = encoder.encode(usage.replaceAll('\r\n', '\r'));
  const endpointBody = JSON.stringify({ messages });
  const scenarios = [
    { bytes: coalesced, cuts: [], expected: 17 },
    // Split inside UTF-8 and between CR and LF in the SSE separator.
    { bytes: coalesced, cuts: [20, splitAt - 1, coalesced.length - 1], expected: 17 },
    { bytes: over, cuts: [max - 4, max + 1], expected: null },
    { bytes: crOnly, cuts: [crOnly.length - 1], expected: 17 },
    // Trailing SSE event without a final blank line before EOF must still be observed on flush().
    { bytes: encoder.encode('data: {"usage":{"prompt_tokens":23}}'), cuts: [], expected: 23 },
    { bytes: encoder.encode('data: {"usage":{"prompt_tokens":29}}\n'), cuts: [], expected: 29 }
  ];
  const records = [];
  let chunks;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  }), { headers: { 'content-type': 'text/event-stream' } });
  const diagnostics = new CacheDiagnostics(null, { sink: record => records.push(record) });
  try {
    for (const { bytes, cuts, expected } of scenarios) {
      const boundaries = [0, ...cuts, bytes.length];
      chunks = boundaries.slice(1).map((end, index) => bytes.subarray(boundaries[index], end));
      records.length = 0;
      const stream = diagnostics.wrap('byte-limit', async function* () {
        const response = await fetch(endpoint, { body: endpointBody });
        yield new Uint8Array(await response.arrayBuffer());
      });
      for await (const body of stream) assert.deepEqual(body, bytes);
      assert.equal(records.find(record => record.type === 'usage')?.usage.prompt_tokens ?? null, expected);
      assert.equal(records.filter(record => record.type === 'capture-gap').length, Number(expected === null));
      assert.equal(records.at(-1).captureGap, expected === null);
    }
  } finally {
    await diagnostics.dispose();
    globalThis.fetch = saved;
  }
});

test('HTTP diagnostics preserve bytes, isolate sessions, compare prefixes and retain raw zero/missing usage', async () => {
  const saved = globalThis.fetch;
  const records = [];
  let usage = { prompt_tokens: 100 };
  let cancelled = false;
  let fail = false;
  let lastBytes;
  globalThis.fetch = async () => {
    if (fail) throw new Error('transport failure');
    const text = `data: ${JSON.stringify({ id: 'req-1', model: 'model', usage, choices: [{ delta: { content: 'SECRET RESPONSE' } }] })}\r\n\r\ndata: [DONE]\r\n\r\n`;
    lastBytes = text;
    const bytes = new TextEncoder().encode(text);
    const response = new Response(new ReadableStream({
      start(controller) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close(); },
      cancel() { cancelled = true; }
    }), { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'http-1', authorization: 'SECRET TOKEN' } });
    Object.defineProperties(response, { url: { value: endpoint }, redirected: { value: true }, type: { value: 'cors' } });
    return response;
  };
  const fake = globalThis.fetch;
  const diagnostics = new CacheDiagnostics(null, { sink: record => records.push(record) });
  const run = async (session, items = messages, cancel = false) => {
    const stream = diagnostics.wrap(session, async function* () {
      const response = await fetch(endpoint, { method: 'POST', body: JSON.stringify({ model: 'model', messages: items, tools: [], stream: true }) });
      assert.equal(response.url, endpoint);
      assert.equal(response.redirected, true);
      assert.equal(response.type, 'cors');
      if (session === 'a' && items === messages) {
        const clone = response.clone();
        assert.equal(clone.url, endpoint);
        assert.equal(clone.type, 'cors');
        assert.equal(await clone.text(), lastBytes);
      }
      if (cancel) await response.body.cancel();
      else assert.equal(await response.text(), lastBytes);
      yield 'done';
    });
    for await (const value of stream) assert.equal(value, 'done');
  };
  try {
    await run('a');
    usage = { prompt_tokens: 101, prompt_tokens_details: { cached_tokens: 0 } };
    await run('a', [...messages, { role: 'assistant', content: 'new' }]);
    await run('a', [{ role: 'user', content: 'changed' }]);
    await Promise.all([run('b'), run('c')]);
    const requests = records.filter(r => r.type === 'request');
    assert.deepEqual(requests.map(r => r.prefixStable), [null, true, false, null, null]);
    assert.equal(requests[2].firstDifference, 0);
    assert.notEqual(requests[3].session, requests[4].session);
    assert.notEqual(requests[3].request, requests[4].request);
    const usages = records.filter(r => r.type === 'usage');
    assert.equal('prompt_tokens_details' in usages[0].usage, false);
    assert.equal(usages[1].usage.prompt_tokens_details.cached_tokens, 0);
    assert.equal(JSON.stringify(records).includes('SECRET'), false);
    const count = records.length;
    await (await fetch(endpoint)).text();
    assert.equal(records.length, count);
    await run('cancel', messages, true);
    assert.ok(cancelled);
    fail = true;
    await assert.rejects(run('failed'), /transport failure/);
    assert.ok(records.some(r => r.type === 'transport-error'));
    fail = false;
    const throwing = new CacheDiagnostics(null, { sink() { throw new Error('observer failed'); } });
    try {
      for await (const value of throwing.wrap('d', async function* () { yield await (await fetch(endpoint, { body: JSON.stringify({ messages }) })).text(); })) assert.ok(value);
    } finally { throwing.dispose(); }
  } finally {
    diagnostics.dispose();
    assert.equal(globalThis.fetch, fake);
    globalThis.fetch = saved;
  }
});
