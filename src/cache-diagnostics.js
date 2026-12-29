import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { appendFile, rename } from 'node:fs/promises';
import path from 'node:path';

const scope = new AsyncLocalStorage();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
let users = 0;
let originalFetch;
let wrappedFetch;
const MAX_EVENT = 1024 * 1024;

// DSH leaves purpose unset for conversation requests. Never infer it from tools or length.
export function auxiliaryPurpose(purpose) {
  return typeof purpose === 'string' && purpose.length ? purpose : null;
}

function readCounter(usage) {
  const candidates = [
    ['prompt_tokens_details.cached_tokens', usage.prompt_tokens_details?.cached_tokens],
    ['input_tokens_details.cached_tokens', usage.input_tokens_details?.cached_tokens],
    ['prompt_cache_hit_tokens', usage.prompt_cache_hit_tokens],
    ['cache_read_input_tokens', usage.cache_read_input_tokens],
    ['cached_tokens', usage.cached_tokens]
  ];
  let status = 'missing-counter';
  for (const [source, value] of candidates) {
    if (Number.isFinite(value) && value >= 0) return { status: 'reported', source, tokens: value };
    if (value != null) status = 'invalid-counter';
  }
  return { status, source: null, tokens: null };
}

function numericUsage(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 2) return {};
  const out = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cached_tokens',
    'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens', 'input_tokens', 'output_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens', 'prompt_tokens_details',
    'input_tokens_details', 'reasoning_tokens']) {
    const item = value[key];
    if (typeof item === 'number' && Number.isFinite(item)) out[key] = item;
    else if (item && typeof item === 'object') out[key] = numericUsage(item, depth + 1);
  }
  return out;
}

function identifier(value) {
  return typeof value === 'string' && value.length <= 256 && /^[\w.:/-]+$/.test(value) ? value : null;
}

function preserveMetadata(target, source) {
  for (const key of ['url', 'redirected', 'type']) {
    Object.defineProperty(target, key, { value: source[key], configurable: true });
  }
  const clone = target.clone.bind(target);
  Object.defineProperty(target, 'clone', { value: () => preserveMetadata(clone(), source), configurable: true });
  return target;
}

// Some chat gateways omit the blank line between consecutive JSON chunks.
// A legal multiline JSON value cannot consist of two independently valid objects.
function splitChatEvent(raw) {
  const lines = raw.replace(/(?:\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/);
  if (lines.length < 2 || !lines.every(line => line.startsWith('data:'))) return null;
  const data = lines.map(line => line.slice(5).replace(/^ /, ''));
  try {
    for (const [index, text] of data.entries()) {
      if (text === '[DONE]' && index === data.length - 1) continue;
      const event = JSON.parse(text);
      if (!Array.isArray(event?.choices) || event.error) return null;
    }
  } catch { return null; }
  return data;
}

// One transport wrapper; only fetches inside an explicitly enabled LLM scope are observed.
function acquire() {
  if (users++ !== 0) return;
  originalFetch = globalThis.fetch;
  const delegate = originalFetch;
  wrappedFetch = async function (input, init) {
    const active = scope.getStore();
    if (!active || active.owner.closed || (active.owner.stopped && !active.owner.repairMalformedSse)) return delegate(input, init);
    let record;
    try {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (!url.pathname.endsWith('/chat/completions') || typeof init?.body !== 'string') {
        return delegate(input, init);
      }
      const body = JSON.parse(init.body);
      if (!Array.isArray(body.messages)) return delegate(input, init);
      record = active.owner.request(active.session, body, url, active.purpose);
    } catch { /* Observation must not fail inference. */ }
    let response;
    try { response = await delegate(input, init); }
    catch (error) {
      if (record) active.owner.emit({ type: 'transport-error', request: record.request });
      throw error;
    }
    if (!record) return response;
    active.owner.emit({ type: 'response', request: record.request, status: response.status,
      requestId: identifier(response.headers.get('x-request-id') ?? response.headers.get('request-id')) });
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    const isSse = contentType.includes('text/event-stream');
    const repair = active.owner.repairMalformedSse && isSse && response.ok && record.stream === true;
    if (!repair && !active.owner.observing) return response;
    if (!response.body || (!isSse && !contentType.includes('application/json'))) {
      active.owner.emit({ type: 'capture-gap', request: record.request,
        reason: !response.body ? 'no-body' : 'unsupported-content-type' });
      return response;
    }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let pending = Buffer.alloc(0);
    let pendingBytes = 0;
    let dropped = false;
    let lineHasContent = false;
    let afterCr = false;
    let afterBlankCr = false;
    let cacheRead = { status: 'no-usage', source: null, tokens: null };
    let completed = false;
    let parseError = false;
    const complete = reason => {
      if (completed) return;
      completed = true;
      active.owner.emit({ type: 'complete', request: record.request, captureGap: dropped || parseError, reason, cacheRead });
    };
    const observe = text => {
      // Some SSE consumers stop at [DONE] without draining the underlying HTTP body.
      if (isSse && text.trim() === '[DONE]') { complete('done'); return; }
      try {
        const event = JSON.parse(text);
        if (!event.usage || typeof event.usage !== 'object') return;
        const counter = readCounter(event.usage);
        // Usage events are snapshots, and a final partial snapshot may omit an earlier counter.
        if (counter.status === 'reported' || cacheRead.status === 'no-usage' ||
            (counter.status === 'invalid-counter' && cacheRead.status !== 'reported')) cacheRead = counter;
        active.owner.emit({ type: 'usage', request: record.request,
          usage: numericUsage(event.usage), cacheRead: counter, responseId: identifier(event.id),
          model: identifier(event.model), systemFingerprint: identifier(event.system_fingerprint) });
      } catch { parseError = true; }
    };
    const emitSseEvent = bytes => {
      let rawEvent;
      try { rawEvent = decoder.decode(bytes); }
      catch { parseError = true; return bytes; }
      if (repair && /[\r\n]data:/.test(rawEvent)) {
        const parts = splitChatEvent(rawEvent);
        if (parts) {
          active.owner.emit({ type: 'sse-repair', request: record.request, events: parts.length });
          for (const part of parts) observe(part);
          return Buffer.from(rawEvent.replace(/(\r\n|\r|\n)(?=data:)/g, '$1$1'));
        }
      }
      const data = rawEvent.split(/\r\n|\r|\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n');
      if (data) observe(data);
      return bytes;
    };
    // Keep only an unfinished event across reads. Grow geometrically, not one
    // retained network buffer per fragment, even for one-byte chunks.
    const append = bytes => {
      const size = pendingBytes + bytes.byteLength;
      if (size > MAX_EVENT) {
        dropped = true;
        active.owner.emit({ type: 'capture-gap', request: record.request, reason: 'event-size-limit' });
        return false;
      }
      if (size > pending.length) {
        const next = Buffer.alloc(Math.min(MAX_EVENT, Math.max(size, pending.length * 2, 1024)));
        pending.copy(next, 0, 0, pendingBytes);
        pending = next;
      }
      pending.set(bytes, pendingBytes);
      pendingBytes = size;
      return true;
    };
    const inspect = (bytes, controller) => {
      // Frame events on the wire before decoding or comparing their byte lengths.
      // CRLF is one line ending even when it crosses a chunk boundary.
      // Keep contiguous unmodified events in the original network chunk.
      let forward = 0;
      let start = 0;
      for (let i = 0; i < bytes.length; i++) {
        const byte = bytes[i];
        const continuesCr = afterCr && byte === 10;
        afterCr = byte === 13;
        if (continuesCr && afterBlankCr) start = i + 1;
        afterBlankCr = false;
        if (continuesCr) continue;
        if (byte !== 10 && byte !== 13) {
          lineHasContent = true;
          continue;
        }
        if (lineHasContent) {
          lineHasContent = false;
          continue;
        }

        const tail = bytes.subarray(start, i);
        let frame = tail;
        if (pendingBytes || tail.length > MAX_EVENT) {
          if (!append(tail)) break;
          frame = pending.subarray(0, pendingBytes);
        }
        const result = emitSseEvent(frame);
        if (controller && (result !== frame || pendingBytes)) {
          if (start > forward) controller.enqueue(bytes.subarray(forward, start));
          // Do not expose a view into the reusable pending buffer.
          controller.enqueue(result === frame ? Buffer.from(frame) : result);
          forward = i;
        }
        pendingBytes = 0;
        afterBlankCr = afterCr;
        start = i + 1;
        if (completed) { start = bytes.length; break; }
      }
      if (controller && start > forward) controller.enqueue(bytes.subarray(forward, start));
      if (start < bytes.length && (dropped || !append(bytes.subarray(start)))) {
        if (pendingBytes) controller?.enqueue(pending.subarray(0, pendingBytes));
        pendingBytes = 0;
        controller?.enqueue(bytes.subarray(start));
      }
    };
    const stream = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        if (!completed && !dropped) {
          if (isSse && repair) return inspect(chunk, controller);
          if (isSse) inspect(chunk);
          else append(chunk);
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (!dropped && pendingBytes) {
          const tail = pending.subarray(0, pendingBytes);
          if (isSse) {
            const frame = emitSseEvent(tail);
            if (repair) controller.enqueue(frame);
          }
          else {
            try { observe(decoder.decode(tail)); } catch { parseError = true; }
          }
        }
        complete('eof');
      },
      cancel() {
        if (!completed) active.owner.emit({ type: 'capture-gap', request: record.request, reason: 'interrupted' });
      }
    }));
    return preserveMetadata(new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers }), response);
  };
  globalThis.fetch = wrappedFetch;
}

export class CacheDiagnostics {
  constructor(filePath, { sink, repairMalformedSse = false, maxBytes = 8 * 1024 * 1024, onStop, maxQueuedBytes = 256 * 1024, writer = appendFile } = {}) {
    this.previous = new Map();
    this.onStop = onStop;
    this.stopped = false;
    this.maxQueuedBytes = maxQueuedBytes;
    this.queuedBytes = 0;
    this.pending = Promise.resolve();
    this.writer = writer;
    this.closed = false;
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.sink = sink;
    this.filePath = filePath;
    this.repairMalformedSse = repairMalformedSse;
    if (!sink && filePath !== undefined && filePath !== null) {
      if (!path.isAbsolute(filePath)) throw new Error('Cache diagnostic path must be absolute');
      mkdirSync(path.dirname(filePath), { recursive: true });
      try { this.bytes = statSync(filePath).size; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    acquire();
  }

  stop(reason) {
    if (this.stopped) return;
    this.stopped = true;
    this.previous.clear();
    try { this.onStop?.(reason); } catch {}
  }

  get observing() { return !this.stopped && Boolean(this.filePath || this.sink); }

  flush() { return this.pending; }

  emit(record) {
    if (this.closed || this.stopped || (!this.filePath && !this.sink)) return;
    try {
      const line = JSON.stringify({ time: new Date().toISOString(), ...record }) + '\n';
      const bytes = Buffer.byteLength(line);
      if (bytes > this.maxBytes || (this.sink && this.bytes + bytes > this.maxBytes)) {
        this.stop('file-size-limit');
        return;
      }
      if (!this.sink && this.queuedBytes + bytes > this.maxQueuedBytes) { this.stop('queue-size-limit'); return; }
      // Reserve space in enqueue order. Rotate in that same queue, after earlier appends drain.
      const rotate = this.bytes + bytes > this.maxBytes;
      this.bytes = rotate ? bytes : this.bytes + bytes;
      if (this.sink) this.sink(JSON.parse(line));
      else {
        this.queuedBytes += bytes;
        this.pending = this.pending.then(async () => {
          try {
            if (this.writeFailed) return;
            if (rotate) {
              try { await rename(this.filePath, `${this.filePath}.1`); }
              catch (error) {
                // An operator may have removed the active file since the last append.
                if (error.code !== 'ENOENT') {
                  this.writeFailed = true;
                  this.stop('rotation-failed');
                  return;
                }
              }
            }
            await this.writer(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
          } catch { this.writeFailed = true; this.stop('write-failed'); }
          finally { this.queuedBytes -= bytes; }
        });
      }
    } catch { this.stop('observer-failed'); }
  }

  request(session, body, url, purpose = null) {
    if (!this.observing) return { stream: body.stream === true };
    const messages = body.messages.map(digest);
    const { messages: ignored, ...config } = body;
    const configDigest = digest(config);
    const key = digest([session, url.origin, url.pathname, body.model, purpose]);
    const previous = this.previous.get(key);
    let firstDifference = null;
    if (previous) {
      for (let i = 0; i < previous.messages.length; i++) {
        if (messages[i] !== previous.messages[i]) { firstDifference = i; break; }
      }
    }
    const record = { type: 'request', request: randomUUID(), session: digest(session),
      requestKind: purpose === null ? 'main' : 'auxiliary',
      stream: typeof body.stream === 'boolean' ? body.stream : null,
      includeUsage: typeof body.stream_options?.include_usage === 'boolean' ? body.stream_options.include_usage : null,
      endpoint: digest(url.origin + url.pathname), model: identifier(body.model),
      messages, configDigest, toolsDigest: body.tools === undefined ? null : digest(body.tools),
      cacheKeyDigest: body.prompt_cache_key === undefined ? null : digest(body.prompt_cache_key),
      previousRequest: previous?.request ?? null, firstDifference,
      prefixStable: previous ? firstDifference === null : null,
      configStable: previous ? configDigest === previous.configDigest : null };
    this.previous.delete(key);
    this.previous.set(key, record);
    if (this.previous.size > 128) this.previous.delete(this.previous.keys().next().value);
    this.emit(record);
    return record;
  }

  wrap(session, next, purpose) {
    if (session === undefined || session === null || this.closed) return next();
    const active = { owner: this, session: String(session), purpose: auxiliaryPurpose(purpose) };
    return (async function* () {
      const stream = scope.run(active, next);
      const iterator = stream[Symbol.asyncIterator]();
      try {
        while (true) {
          const result = await scope.run(active, () => iterator.next());
          if (result.done) return;
          yield result.value;
        }
      } finally { if (iterator.return) await scope.run(active, () => iterator.return()); }
    })();
  }

  dispose() {
    if (this.closed) return this.flush();
    this.closed = true;
    this.previous.clear();
    if (--users === 0 && globalThis.fetch === wrappedFetch) globalThis.fetch = originalFetch;
    return this.flush();
  }
}
