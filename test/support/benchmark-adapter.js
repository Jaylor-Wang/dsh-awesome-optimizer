import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { response } from './runtime.js';

export async function createAdapter({ provider, model }) {
  if (model === 'empty') return null;
  if (model === 'incomplete') return { stream() {} };
  return new class extends LlmAdapter {
    async resolveModel() {
      return { provider, id: model, name: model, context: { contextWindow: 128000 } };
    }

    stream() {
      return response([{ type: 'text', text: 'canary-eu' }], undefined, { inputTokens: 17, outputTokens: 3 });
    }
  }();
}
