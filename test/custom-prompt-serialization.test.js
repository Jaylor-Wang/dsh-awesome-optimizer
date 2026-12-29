import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyCustomPrompt } from '../src/custom-prompt.js';

test('customPrompt registers finite section orders and only wraps assembly for replace-all', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-section-order-test-'));
  const globalFile = path.join(tempDir, 'SYSTEM.md');
  const missingGlobalFile = path.join(tempDir, 'missing-SYSTEM.md');
  fs.writeFileSync(globalFile, 'ORDERED_CUSTOM_PROMPT', 'utf8');

  const configurations = [
    { placement: 'replace-all', globalFile, hasCustomPrompt: true },
    { placement: 'suffix', globalFile, hasCustomPrompt: true },
    { placement: 'suffix', globalFile, sectionOrder: Infinity, hasCustomPrompt: true },
    { placement: 'suffix', globalFile: missingGlobalFile, mergeStrategy: 'global-only', hasCustomPrompt: false }
  ];

  try {
    for (const options of configurations) {
      let assemble;
      const registeredSections = [];
      const ctx = {
        on(event, handler) {
          if (event === 'system-prompt/assemble') assemble = handler;
        },
        get() { return null; },
        systemPrompt: { section: definition => registeredSections.push(definition) }
      };
      const manager = applyCustomPrompt(ctx, {
        enabled: true,
        injectEnvironmentFacts: true,
        hotReload: false,
        sectionOrder: 500,
        ...options
      });

      try {
        const context = { workspaceRoot: tempDir };
        const sections = registeredSections.map(section => ({
          name: section.name,
          order: section.order,
          text: section.text(context)
        }));
        const input = { sections };
        assert.equal(Boolean(assemble), options.placement === 'replace-all');
        const contexts = [{ name: 'downstream-context', text: 'Downstream state' }];
        const result = assemble ? await assemble(input, context, async () => ({ ...input, contexts })) : input;
        if (assemble) assert.equal(result.contexts, contexts);
        const persistedSections = JSON.parse(JSON.stringify(result.sections));
        assert.ok(persistedSections.every(section => Number.isFinite(section.order)));

        const customSection = persistedSections.find(section => section.name === 'optimizer:custom-prompt');
        const environmentSection = persistedSections.find(section => section.name === 'optimizer:environment-facts');
        const expectedOrder = options.sectionOrder === Infinity ? 10300 : (options.sectionOrder ?? 500);

        assert.equal(Boolean(customSection), true);
        if (customSection) {
          assert.equal(customSection.order, expectedOrder);
          if (options.hasCustomPrompt) assert.match(customSection.text, /ORDERED_CUSTOM_PROMPT/);
          else assert.equal(customSection.text, '');
        }
        assert.equal(environmentSection?.order, expectedOrder + 1);
        assert.match(environmentSection?.text ?? '', /Host Environment & Tooling Facts/);
      } finally {
        manager.dispose();
      }
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
