import { describe, expect, it } from 'vitest';
import {
  OpenAIStreamToGeminiConverter,
  geminiToOpenAIRequest,
  openAIResponseToGemini,
} from '../src/core/proxy/openaiAdapter';
import {
  ClaudeStreamToGeminiConverter,
  claudeResponseToGemini,
  geminiToClaudeRequest,
} from '../src/core/proxy/claudeAdapter';

describe('OpenAI adapter', () => {
  it('converts Gemini request (system, image, tools, multi-turn tool response) to OpenAI format', () => {
    const req = geminiToOpenAIRequest(
      {
        systemInstruction: { parts: [{ text: 'You are helpful.' }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Check this image' },
              { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
            ],
          },
          {
            role: 'model',
            parts: [{ functionCall: { name: 'get_time', args: { tz: 'UTC' } } }],
          },
          {
            role: 'user',
            parts: [{ functionResponse: { name: 'get_time', response: { now: '12:00' } } }],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_time',
                description: 'Get time',
                parameters: { type: 'OBJECT', properties: { tz: { type: 'STRING', maxLength: '10' } } },
              },
            ],
          },
        ],
        generationConfig: { temperature: 0.2, maxOutputTokens: 512 },
      },
      'gpt-4o',
      true
    );

    expect(req.model).toBe('gpt-4o');
    expect(req.stream).toBe(true);
    expect(req.max_tokens).toBe(512);
    const messages = req.messages as Array<Record<string, any>>;
    expect(messages[0]).toEqual({ role: 'system', content: 'You are helpful.' });
    expect(messages[1].role).toBe('user');
    expect(messages[1].content[1].image_url.url).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(messages[2].tool_calls[0].function.name).toBe('get_time');
    expect(messages[3].role).toBe('tool');
    expect(messages[3].tool_call_id).toBe(messages[2].tool_calls[0].id);

    const tools = req.tools as Array<Record<string, any>>;
    expect(tools[0].function.parameters.type).toBe('object');
    expect(tools[0].function.parameters.properties.tz.maxLength).toBe(10);
  });

  it('converts OpenAI non-stream and stream SSE (reasoning + text + fragmented tool_calls + usage)', () => {
    const nonStream = openAIResponseToGemini({
      choices: [
        {
          message: {
            reasoning_content: 'thinking...',
            content: 'hello',
            tool_calls: [{ id: 'c1', function: { name: 'run', arguments: '{"cmd":"ls"}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    });
    expect(nonStream.usage).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    const parts = (nonStream.gemini.candidates as any)[0].content.parts;
    expect(parts[0]).toEqual({ text: 'thinking...', thought: true });
    expect(parts[1]).toEqual({ text: 'hello' });
    expect(parts[2].functionCall).toEqual({ id: 'c1', name: 'run', args: { cmd: 'ls' } });

    const conv = new OpenAIStreamToGeminiConverter();
    const ev1 = conv.processDataLine(JSON.stringify({ choices: [{ delta: { reasoning_content: 'step1' } }] }));
    const ev2 = conv.processDataLine(
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', function: { name: 'get_time', arguments: '{"t' } }] } }],
      })
    );
    const ev3 = conv.processDataLine(
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'z":"UTC"}' } }] } }],
      })
    );
    const ev4 = conv.processDataLine(
      JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      })
    );
    expect(ev1[0].candidates).toBeTruthy();
    expect(ev2).toHaveLength(0);
    expect(ev3).toHaveLength(0);
    expect((ev4[0].candidates as any)[0].content.parts[0].functionCall).toEqual({
      id: 'call_9',
      name: 'get_time',
      args: { tz: 'UTC' },
    });
    expect(conv.getUsage()).toEqual({ inputTokens: 12, outputTokens: 8, totalTokens: 20 });
  });
});

describe('Claude adapter', () => {
  it('converts Gemini request to Anthropic /v1/messages format', () => {
    const req = geminiToClaudeRequest(
      {
        systemInstruction: { parts: [{ text: 'Be concise.' }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Look' },
              { inlineData: { mimeType: 'image/jpeg', data: 'abc123' } },
            ],
          },
          { role: 'model', parts: [{ functionCall: { name: 'echo', args: { v: 1 } } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'echo', response: { ok: true } } }] },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'echo',
                description: 'Echo value',
                parameters: { type: 'OBJECT', properties: { v: { type: 'INTEGER' } } },
              },
            ],
          },
        ],
        generationConfig: { maxOutputTokens: 256 },
      },
      'claude-sonnet-4-5',
      true
    );

    expect(req.model).toBe('claude-sonnet-4-5');
    expect(req.system).toBe('Be concise.');
    expect(req.max_tokens).toBe(256);
    const messages = req.messages as Array<Record<string, any>>;
    expect(messages[0].content[1].source.media_type).toBe('image/jpeg');
    expect(messages[1].content[0].type).toBe('tool_use');
    expect(messages[2].content[0].type).toBe('tool_result');
    expect(messages[2].content[0].tool_use_id).toBe(messages[1].content[0].id);
  });

  it('converts Claude non-stream and stream SSE (thinking + text + input_json_delta + usage)', () => {
    const nonStream = claudeResponseToGemini({
      content: [
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: 'done' },
        { type: 'tool_use', id: 'tu_1', name: 'get_time', input: { tz: 'Asia/Shanghai' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 15, output_tokens: 25 },
    });
    expect(nonStream.usage).toEqual({ inputTokens: 15, outputTokens: 25, totalTokens: 40 });
    const parts = (nonStream.gemini.candidates as any)[0].content.parts;
    expect(parts[0]).toEqual({ text: 'hmm', thought: true });
    expect(parts[2].functionCall).toEqual({ id: 'tu_1', name: 'get_time', args: { tz: 'Asia/Shanghai' } });

    const conv = new ClaudeStreamToGeminiConverter();
    conv.processEvent('message_start', JSON.stringify({ message: { usage: { input_tokens: 11 } } }));
    const tEv = conv.processEvent(
      'content_block_delta',
      JSON.stringify({ index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } })
    );
    expect((tEv[0].candidates as any)[0].content.parts[0]).toEqual({ text: 'plan', thought: true });

    conv.processEvent(
      'content_block_start',
      JSON.stringify({ index: 1, content_block: { type: 'tool_use', id: 'tu_2', name: 'run_cmd', input: {} } })
    );
    conv.processEvent(
      'content_block_delta',
      JSON.stringify({ index: 1, delta: { type: 'input_json_delta', partial_json: '{"cmd":' } })
    );
    conv.processEvent(
      'content_block_delta',
      JSON.stringify({ index: 1, delta: { type: 'input_json_delta', partial_json: '"echo hi"}' } })
    );
    const toolEv = conv.processEvent('content_block_stop', JSON.stringify({ index: 1 }));
    expect((toolEv[0].candidates as any)[0].content.parts[0].functionCall).toEqual({
      id: 'tu_2',
      name: 'run_cmd',
      args: { cmd: 'echo hi' },
    });

    conv.processEvent(
      'message_delta',
      JSON.stringify({ delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 19 } })
    );
    const stopEv = conv.processEvent('message_stop', '{}');
    expect((stopEv[0].usageMetadata as any).totalTokenCount).toBe(30);
    expect(conv.getUsage()).toEqual({ inputTokens: 11, outputTokens: 19, totalTokens: 30 });
  });
});

it('ignores non-object OpenAI SSE payloads and invalid tool array entries', () => {
  const converter = new OpenAIStreamToGeminiConverter();
  expect(converter.processDataLine('null')).toEqual([]);
  expect(converter.processDataLine('[]')).toEqual([]);
  expect(converter.processDataLine('{"choices":[{"delta":{"content":"ok","tool_calls":[null]}}]}')).toMatchObject([
    { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
  ]);
});

it('ignores non-object Claude SSE payloads without blocking the next event', () => {
  const converter = new ClaudeStreamToGeminiConverter();
  expect(converter.processEvent('', 'null')).toEqual([]);
  expect(converter.processEvent('content_block_delta', '[]')).toEqual([]);
  expect(converter.processEvent('content_block_delta', '{"delta":{"type":"text_delta","text":"ok"}}')).toMatchObject([
    { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
  ]);
});
