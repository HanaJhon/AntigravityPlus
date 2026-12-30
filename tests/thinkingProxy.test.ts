import { describe, expect, it } from 'vitest';
import { applyGeminiThinkingConfig, applyClaudeThinkingConfig } from '../src/core/proxy/thinkingInjector';
import { geminiToOpenAIRequest } from '../src/core/proxy/openaiAdapter';
import { geminiToClaudeRequest } from '../src/core/proxy/claudeAdapter';

describe('thinking proxy adapters', () => {
  it('injects Gemini level and budget modes', () => {
    expect(applyGeminiThinkingConfig({ generationConfig: { thinkingBudget: 10 } }, 'gemini-4-neon', 'xhigh').generationConfig).toEqual({ thinkingLevel: 'XHIGH' });
    expect(applyGeminiThinkingConfig({ generationConfig: { thinkingLevel: 'HIGH' } }, 'gemini-2.5-flash', 'low').generationConfig).toEqual({ thinkingBudget: 1024 });
    expect(applyGeminiThinkingConfig({}, 'gemini-2.5-pro', 'off').generationConfig.thinkingBudget).toBe(1024);
    expect(applyGeminiThinkingConfig({ foo: 1 }, 'gemini-4-neon')).toEqual({ foo: 1 });
  });
  it('maps OpenAI reasoning effort', () => {
    const out = geminiToOpenAIRequest({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'gpt-5', false, 'low');
    expect(out.reasoning_effort).toBe('low');
  });
  it('maps Claude extended thinking and removes sampling controls', () => {
    const out = geminiToClaudeRequest({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 100, temperature: .2, topP: .8 } }, 'claude-sonnet-5-5', false, 'high');
    expect((out.thinking as any).budget_tokens).toBe(24576);
    expect((out.max_tokens as number) > 16384).toBe(true);
    expect(out.temperature).toBeUndefined();
    expect(out.top_p).toBeUndefined();
  });
});
