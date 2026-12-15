import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyCustomPrompt } from '../src/custom-prompt.js';

test('customPrompt gives every injected prompt section a finite serializable order', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-section-order-test-'));
  const globalFile = path.join(tempDir, 'SYSTEM.md');
  const missingGlobalFile = path.join(tempDir, 'missing-SYSTEM.md');
  fs.writeFileSync(globalFile, 'ORDERED_CUSTOM_PROMPT', 'utf8');

  const configurations = [
    { placement: 'replace-all', globalFile, hasCustomPrompt: true },
    { placement: 'suffix', globalFile, hasCustomPrompt: true },
    { placement: 'suffix', globalFile, sectionOrder: Infinity, registered: true, hasCustomPrompt: true },
    { placement: 'suffix', globalFile: missingGlobalFile, hasCustomPrompt: false }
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
        ...(options.registered
          ? { systemPrompt: { section: definition => registeredSections.push(definition) } }
          : {})
      };
      const manager = applyCustomPrompt(ctx, {
        enabled: true,
        hotReload: false,
        sectionOrder: 500,
        ...options
      });

      try {
        const sections = registeredSections.map(section => ({
          name: section.name,
          order: section.order,
          text: section.text({})
        }));
        const result = assemble({ sections }, {});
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
