import { describe, expect, it } from 'vitest';
import { getModelThinkingSpec, buildThinkingVariantModelId, parseThinkingVariantModelId, thinkingLevelLabel } from '../src/shared/thinkingCatalog';

describe('thinking catalog', () => {
  it('covers official families and labels', () => {
    for (const id of ['gemini-4-neon','gemini-4-carbon','gemini-4-argon','gemini-helium','gemini-4-hydrogen','gemini-3.8-flash','gemini-3.1-pro','gemini-3-flash','gemini-3-pro','gemini-2.5-pro','gemini-2.5-flash','gemini-2.5-flash-lite','claude-opus-5-5','claude-sonnet-5.5','claude-opus-4-1','claude-3-7-sonnet','gpt-6','gpt-5','codex','o1','o3','o4']) {
      const spec = getModelThinkingSpec(id);
      expect(spec.known).toBe(true);
      expect(spec.supportedLevels.length).toBeGreaterThan(0);
    }
    expect(getModelThinkingSpec('gemini-4-neon').defaultLevel).toBe('high');
    expect(getModelThinkingSpec('gemini-2.5-pro').geminiMode).toBe('budget');
    expect(getModelThinkingSpec('gemini-4-carbon').geminiMode).toBe('level');
    expect(thinkingLevelLabel('xhigh')).toBe('Extra');
    expect(thinkingLevelLabel('max')).toBe('Max');
  });
  it('builds and parses variants with prefixes and boundaries', () => {
    expect(buildThinkingVariantModelId('google/gemini-4-neon', 'xhigh')).toBe('gemini-4-neon-xhigh');
    expect(parseThinkingVariantModelId('models/gemini-4-neon-xhigh')).toEqual({ baseModelId: 'gemini-4-neon', level: 'xhigh' });
    expect(parseThinkingVariantModelId('gemini-4-neon')).toBeNull();
    expect(parseThinkingVariantModelId('-high')).toBeNull();
  });
  it('uses complete unknown fallback', () => {
    const spec = getModelThinkingSpec('custom-model');
    expect(spec.known).toBe(false);
    expect(spec.defaultLevel).toBeUndefined();
    expect(spec.supportedLevels).toEqual(['off','minimal','low','medium','high','xhigh','max']);
  });
});
