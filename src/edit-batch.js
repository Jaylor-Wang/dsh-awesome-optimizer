import { HarnessError } from '@deepseek-ai/dsh-llm';
import { normalizePath } from './runtime-policy.js';
import { buildEditFailureHint } from './edit-recovery.js';
import { getFsService, getWorkingDirectory, readFilePreflight } from './fs-preflight.js';

export const EDIT_BATCH_TOOL = 'edit_batch';

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    count++;
    pos = haystack.indexOf(needle, pos + needle.length);
  }
  return count;
}

export function simulateEditsOnContent(initialContent, items, normalizeLineEndings = true) {
  const normalize = text => (normalizeLineEndings ? text.replaceAll('\r\n', '\n') : text);
  let simulated = normalize(initialContent);
  for (const [position, { index, item }] of items.entries()) {
    const snapshotNote = position > 0 ? '\nContext shown after simulating earlier edits in this batch.' : '';
    const oldString = normalize(item.old_string);
    if (!oldString) {
      return {
        ok: false,
        failedIndex: index,
        reason: `Pre-flight failed at edit #${index + 1} (${item.file_path}): old_string must be non-empty.`
      };
    }
    const matches = countOccurrences(simulated, oldString);
    if (matches === 0) {
      const hint = buildEditFailureHint(simulated, oldString, { filePath: item.file_path });
      return {
        ok: false,
        failedIndex: index,
        reason: `Pre-flight failed at edit #${index + 1} (${item.file_path}): old_string not found (no changes written to this file).${snapshotNote}\n\n${hint}`
      };
    }
    if (!item.replace_all && matches > 1) {
      const hint = buildEditFailureHint(simulated, oldString, { filePath: item.file_path });
      return {
        ok: false,
        failedIndex: index,
        reason: `Pre-flight failed at edit #${index + 1} (${item.file_path}): old_string matched ${matches} locations; set replace_all=true or provide more context.${snapshotNote}\n\n${hint}`
      };
    }
    simulated = simulated.split(oldString).join(normalize(item.new_string));
  }
  return { ok: true };
}

async function resolveCachedTarget(filePath, { fsService, cwd, signal, cache }) {
  if (cache.has(filePath)) return cache.get(filePath);
  if (typeof fsService?.resolve !== 'function') {
    const entry = { ok: false, reason: 'Pre-flight could not verify the target identity through the native filesystem service.' };
    cache.set(filePath, entry);
    return entry;
  }
  try {
    const target = await fsService.resolve(filePath, { cwd, signal });
    signal.throwIfAborted();
    if (typeof target?.targetKey === 'string' && target.targetKey) {
      const entry = { ok: true, target };
      cache.set(filePath, entry);
      return entry;
    }
    const entry = { ok: false, reason: 'Pre-flight could not verify the target identity through the native filesystem service.' };
    cache.set(filePath, entry);
    return entry;
  } catch (error) {
    signal.throwIfAborted();
    if (error?.code === 'ENOENT' || error?.code === 'FS_NOT_FOUND') {
      const entry = { ok: false, missing: true, reason: 'Pre-flight failed: target file does not exist.' };
      cache.set(filePath, entry);
      return entry;
    }
    const detail = error instanceof Error && error.message
      ? error.message
      : (typeof error?.code === 'string' ? error.code : 'access denied');
    const codeTag = typeof error?.code === 'string' && !detail.includes(error.code) ? ` (${error.code})` : '';
    const entry = { ok: false, reason: `Pre-flight failed to resolve target: ${detail}${codeTag}.` };
    cache.set(filePath, entry);
    return entry;
  }
}

async function validateAndGroupEdits(edits, { isAtomic, fsService, cwd, signal }) {
  const editsByPath = new Map();
  const invalidEntries = new Map();
  const pathKeys = new Map();
  const targetsByPath = new Map();
  const canOpportunisticallyResolve = !isAtomic && edits.length > 1 && typeof fsService?.resolve === 'function';

  for (let index = 0; index < edits.length; index++) {
    const item = edits[index];
    if (!item || typeof item.file_path !== 'string' || !item.file_path.trim() || typeof item.old_string !== 'string' || typeof item.new_string !== 'string') {
      invalidEntries.set(index, 'Invalid edit entry: file_path, old_string, and new_string must be strings.');
      continue;
    }
    if (!item.old_string || item.old_string === item.new_string) {
      invalidEntries.set(index, 'Invalid edit entry: old_string must be non-empty and differ from new_string.');
      continue;
    }

    let pathKey = normalizePath(item.file_path, cwd) || item.file_path.trim();
    let target;
    if (isAtomic) {
      if (typeof item.sandbox_permissions === 'string') {
        invalidEntries.set(index, 'Strict preflight is incompatible with sandbox_permissions. No approval was requested.');
        continue;
      }
      if (typeof item.justification === 'string') {
        invalidEntries.set(index, 'justification requires sandbox_permissions, which strict preflight does not accept.');
        continue;
      }
      signal.throwIfAborted();
      const resolved = await resolveCachedTarget(item.file_path, {
        fsService, cwd, signal, cache: targetsByPath
      });
      if (!resolved.ok) {
        invalidEntries.set(index, resolved.reason);
        continue;
      }
      target = resolved.target;
      pathKey = target.targetKey;
    } else if (canOpportunisticallyResolve && typeof item.sandbox_permissions !== 'string') {
      // Group aliased/symlinked paths onto the same physical identity when the host fs resolves them.
      signal.throwIfAborted();
      const resolved = await resolveCachedTarget(item.file_path, {
        fsService, cwd, signal, cache: targetsByPath
      });
      if (resolved.ok) {
        target = resolved.target;
        pathKey = target.targetKey;
      }
    }

    pathKeys.set(index, pathKey);
    if (!editsByPath.has(pathKey)) editsByPath.set(pathKey, []);
    editsByPath.get(pathKey).push({ index, item, target });
  }

  return { editsByPath, invalidEntries, pathKeys };
}

async function runEditPreflight(editsByPath, { isAtomic, fsService, cwd, signal, maxPreflightBytes }) {
  const preflightBlockedPaths = new Map();

  for (const [pathKey, group] of editsByPath.entries()) {
    const shouldPreflight = isAtomic || group.length > 1;
    if (!shouldPreflight) continue;
    if (group.some(({ item }) => typeof item.sandbox_permissions === 'string')) continue;

    // Resolve aliases to one simulation; strict mode requires every distinct path to be readable.
    const inputs = isAtomic
      ? new Map(group.map(entry => [entry.item.file_path, entry.target]))
      : new Map([[group[0].item.file_path, group[0].target]]);

    let content;
    for (const [filePath, target] of inputs) {
      signal.throwIfAborted();
      const probe = await readFilePreflight({
        filePath,
        cwd,
        fsService,
        target,
        signal,
        maxBytes: maxPreflightBytes,
        allowReadFile: true
      });
      signal.throwIfAborted();

      if (probe.reason === 'missing') {
        preflightBlockedPaths.set(pathKey, { failedIndex: group[0].index, reason: `Pre-flight failed (${filePath}): target file does not exist (no changes written).` });
        break;
      }
      if (probe.reason === 'oversized') {
        if (isAtomic) {
          preflightBlockedPaths.set(pathKey, { reason: `Pre-flight skipped (${filePath}): file exceeds maxPreflightBytes (${maxPreflightBytes} bytes; no edits dispatched).` });
        }
        break;
      }
      if (!probe.ok || (content !== undefined && probe.content !== content)) {
        if (isAtomic) {
          preflightBlockedPaths.set(pathKey, { reason: `Pre-flight could not verify a readable, consistent snapshot for ${filePath} (no edits dispatched).` });
        }
        break;
      }
      content = probe.content;
    }

    if (content !== undefined && !preflightBlockedPaths.has(pathKey)) {
      const sim = simulateEditsOnContent(content, group, true);
      if (!sim.ok) preflightBlockedPaths.set(pathKey, sim);
    }
  }

  return preflightBlockedPaths;
}

export function registerEditBatchTool(ctx, config, { stateFor, dispatchSubCall }) {
  ctx.tools.register({
    name: EDIT_BATCH_TOOL,
    description: 'Batch targeted literal edits across one or more files. Runs in order with native edit policies.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['edits'],
      properties: {
        atomic: {
          type: 'boolean',
          description: `Preflight all edits before writing. Stop on first dispatch failure, with no rollback. Incompatible with sandbox_permissions. Default: ${config.atomicEdits}.`
        },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: config.maxBatchEdits,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['file_path', 'old_string', 'new_string'],
            properties: {
              file_path: { type: 'string', description: 'Path to edit. Supply before old_string and new_string.' },
              old_string: { type: 'string', description: 'Literal text from the current file or an earlier edit in this batch. Preserve spaces and indentation. Omit read line numbers.' },
              new_string: { type: 'string', description: 'Replacement text. Empty deletes the match.' },
              replace_all: { type: 'boolean', description: 'Default false: old_string must occur exactly once.' },
              justification: { type: 'string', description: 'Required with sandbox_permissions. Explain why this edit needs wider access in one sentence.' },
              sandbox_permissions: {
                type: 'string',
                enum: ['workspace-write', 'danger-full-access'],
                description: 'Narrowest wider mode for one retry of this exact sandbox-denied edit.'
              }
            }
          }
        }
      }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }]
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const edits = Array.isArray(args?.edits) ? args.edits : [];
      if (edits.length === 0) {
        throw new HarnessError('edit_batch requires at least one edit entry in "edits".', 'INVALID_EDIT_BATCH_ARGS');
      }
      if (edits.length > config.maxBatchEdits) {
        throw new HarnessError(
          `edit_batch received ${edits.length} edits, exceeding maxBatchEdits (${config.maxBatchEdits}).`,
          'EDIT_BATCH_LIMIT_EXCEEDED'
        );
      }

      const isAtomic = typeof args?.atomic === 'boolean' ? args.atomic : config.atomicEdits;
      const session = exec.agent?.session;
      const state = stateFor(session);
      if (state) {
        state.editBatchesExecuted++;
        state.editsRequested += edits.length;
      }

      const fsService = getFsService(ctx);
      const cwd = getWorkingDirectory(ctx, session);

      const { editsByPath, invalidEntries, pathKeys } = await validateAndGroupEdits(edits, {
        isAtomic,
        fsService,
        cwd,
        signal: exec.signal
      });
      const preflightBlockedPaths = await runEditPreflight(editsByPath, {
        isAtomic,
        fsService,
        cwd,
        signal: exec.signal,
        maxPreflightBytes: config.maxPreflightBytes
      });

      if (isAtomic && (invalidEntries.size > 0 || preflightBlockedPaths.size > 0)) {
        if (state) state.editsFailed += edits.length;
        const reasons = [];
        for (const [index, msg] of invalidEntries.entries()) {
          reasons.push(`=== [ERROR] ${String(edits[index]?.file_path ?? `<invalid-${index}>`)} ===\n[ERROR] ${msg}`);
        }
        for (const { reason } of preflightBlockedPaths.values()) {
          reasons.push(`=== [ERROR] Pre-flight ===\n[ERROR] ${reason}`);
        }
        throw new HarnessError(
          `${reasons.join('\n\n')}\n\n[Atomic edit_batch aborted before any file was modified.]`,
          'EDIT_BATCH_PREFLIGHT_FAILED'
        );
      }

      const failedPaths = new Set();
      const subResults = [];
      let stoppedAt = null;
      let applied = 0;

      for (let index = 0; index < edits.length; index++) {
        const item = edits[index];
        if (exec.signal.aborted) {
          if (applied === 0) exec.signal.throwIfAborted();
          if (state) state.editsFailed++;
          subResults.push({
            filePath: item?.file_path ?? `<invalid-${index}>`,
            isError: true,
            text: `[ERROR] Skipped edit #${index + 1}: batch cancelled.`
          });
          continue;
        }
        if (invalidEntries.has(index)) {
          if (state) state.editsFailed++;
          subResults.push({
            filePath: String(item?.file_path ?? `<invalid-${index}>`),
            isError: true,
            text: `[ERROR] ${invalidEntries.get(index)}`
          });
          continue;
        }
        if (stoppedAt !== null) {
          if (state) state.editsFailed++;
          subResults.push({
            filePath: item.file_path,
            isError: true,
            text: `[ERROR] Skipped edit #${index + 1}: strict batch stopped after edit #${stoppedAt} failed.`
          });
          continue;
        }
        const pathKey = pathKeys.get(index);
        const preflightFailure = preflightBlockedPaths.get(pathKey);
        if (preflightFailure) {
          if (state) state.editsFailed++;
          const { failedIndex, reason } = preflightFailure;
          subResults.push({
            filePath: item.file_path,
            isError: true,
            text: index === failedIndex
              ? `[ERROR] ${reason}`
              : `[ERROR] Skipped edit #${index + 1}: pre-flight blocked this file at edit #${failedIndex + 1}.`
          });
          continue;
        }
        if (failedPaths.has(pathKey)) {
          if (state) state.editsFailed++;
          subResults.push({
            filePath: item.file_path,
            isError: true,
            text: `[ERROR] Skipped edit #${index + 1} after an earlier failure on ${item.file_path} to prevent partial corruption.`
          });
          continue;
        }

        const editArgs = {
          file_path: item.file_path,
          old_string: item.old_string,
          new_string: item.new_string,
          ...(typeof item.replace_all === 'boolean' ? { replace_all: item.replace_all } : {}),
          ...(typeof item.justification === 'string' ? { justification: item.justification } : {}),
          ...(typeof item.sandbox_permissions === 'string' ? { sandbox_permissions: item.sandbox_permissions } : {})
        };

        const result = await dispatchSubCall(exec, 'edit', editArgs, `${exec.callId}:edit-batch-${index}`);
        if (result.isError) {
          if (state) state.editsFailed++;
          if (isAtomic) stoppedAt = index + 1;
          failedPaths.add(pathKey);
          const msg = result.error?.message
            ?? result.content?.filter(b => b.type === 'text').map(b => b.text).join('\n')
            ?? 'Edit failed';
          subResults.push({
            filePath: item.file_path,
            isError: true,
            text: `[ERROR] ${msg}`
          });
        } else {
          applied++;
          if (state) state.editsSucceeded++;
          const text = (result.content ?? [])
            .filter(block => block.type === 'text')
            .map(block => block.text)
            .join('\n') || `Edited ${item.file_path}`;
          subResults.push({
            filePath: item.file_path,
            isError: false,
            text
          });
        }
      }

      const notApplied = edits.length - applied;
      const rendered = subResults
        .map(entry => `=== [${entry.isError ? 'ERROR' : 'EDIT'}] ${entry.filePath} ===\n${entry.text}`)
        .join('\n\n');

      if (applied === 0) throw new HarnessError(rendered, 'EDIT_BATCH_ALL_FAILED');
      if (notApplied > 0) {
        const message = `[PARTIAL] edit_batch: ${applied}/${edits.length} edits succeeded; ${notApplied} failed or were skipped. Applied edits were not rolled back. Do not retry the entire batch.\n\n${rendered}`;
        // Preserve best-effort success semantics; strict batches signal failure to the caller.
        if (isAtomic || exec.signal.aborted) throw new HarnessError(message, 'EDIT_BATCH_PARTIAL');
        return message;
      }
      return rendered;
    }
  }, { when: ({ agent }) => ctx.tools.get('edit', agent) !== undefined });
}
