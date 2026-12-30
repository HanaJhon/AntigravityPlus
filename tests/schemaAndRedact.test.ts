import { describe, expect, it } from 'vitest';
import { fixSchema, normalizeGeminiTools } from '../src/core/proxy/schemaFix';
import { maskApiKey, redactSecrets, isLoopbackUrl, buildUpstreamUrl } from '../src/shared/redact';

describe('schemaFix', () => {
  it('converts string integer bounds to numbers and uppercase enum types to lowercase', () => {
    const req = {
      tools: [
        {
          functionDeclarations: [
            {
              name: 'updateSteps',
              parameters: {
                type: 'OBJECT',
                minProperties: '1',
                maxProperties: '10',
                properties: {
                  steps: {
                    type: 'ARRAY',
                    minItems: '0',
                    maxItems: '20',
                    items: {
                      type: 'STRING',
                      minLength: '2',
                      maxLength: '100',
                    },
                  },
                },
              },
            },
          ],
        },
      ],
    };

    const changed = normalizeGeminiTools(req);
    expect(changed).toBe(true);
    const params = req.tools[0].functionDeclarations[0].parameters as Record<string, any>;
    expect(params.type).toBe('object');
    expect(params.minProperties).toBe(1);
    expect(params.maxProperties).toBe(10);
    expect(params.properties.steps.type).toBe('array');
    expect(params.properties.steps.minItems).toBe(0);
    expect(params.properties.steps.maxItems).toBe(20);
    expect(params.properties.steps.items.type).toBe('string');
    expect(params.properties.steps.items.minLength).toBe(2);
    expect(params.properties.steps.items.maxLength).toBe(100);
  });

  it('handles non-object and already-valid schemas safely', () => {
    expect(fixSchema(null)).toBe(false);
    expect(fixSchema('hello')).toBe(false);
    expect(normalizeGeminiTools({})).toBe(false);
    expect(fixSchema({ type: 'object', maxItems: 5 })).toBe(false);
  });
});

describe('redact & url helpers', () => {
  it('masks api keys and redacts secrets from arbitrary error messages', () => {
    const fakeKey = ['sk', 'test1234567890abcdef9999'].join('-');
    expect(maskApiKey(fakeKey)).toBe(['sk', '***9999'].join('-'));
    const leaked = `Upstream failed with Authorization: Bearer ${fakeKey} and x-api-key=${fakeKey}`;
    const cleaned = redactSecrets(leaked, [fakeKey]);
    expect(cleaned).not.toContain(fakeKey);
    expect(cleaned).toContain(['sk', '***9999'].join('-'));
  });

  it('detects loopback URLs and builds clean upstream URLs', () => {
    expect(isLoopbackUrl('http://127.0.0.1:17777')).toBe(true);
    expect(isLoopbackUrl('http://localhost:17778')).toBe(true);
    expect(isLoopbackUrl('https://api.example.com')).toBe(false);

    expect(buildUpstreamUrl('https://api.example.com/v1/', 'openai', '/v1/chat/completions')).toBe(
      'https://api.example.com/v1/chat/completions'
    );
    expect(buildUpstreamUrl('https://api.example.com/v1beta', 'gemini', '/v1beta/models')).toBe(
      'https://api.example.com/v1beta/models'
    );
  });
});
