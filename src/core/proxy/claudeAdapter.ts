import { fixSchema } from './schemaFix';
import { GeminiPart, GeminiRequest, UsageTokens } from './openaiAdapter';
import type { ThinkingLevel } from '../../shared/thinkingCatalog';
import { applyClaudeThinkingConfig } from './thinkingInjector';

function safeJsonParseObject(str: string): Record<string, unknown> {
  if (!str || !str.trim()) return {};
  try {
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: str };
  }
}

export function mapClaudeStopReason(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
    case 'tool_use':
      return 'STOP';
    case 'max_tokens':
      return 'MAX_TOKENS';
    default:
      return 'STOP';
  }
}

/** 将 Gemini genai 请求转换为 Anthropic /v1/messages 请求体 */
export function geminiToClaudeRequest(
  geminiReq: GeminiRequest,
  upstreamModel: string,
  stream: boolean,
  thinkingLevel?: ThinkingLevel
): Record<string, unknown> {
  const systemText = (geminiReq.systemInstruction?.parts || [])
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text!)
    .join('');

  const messages: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];
  const pendingToolIdsByName = new Map<string, string[]>();
  let toolCounter = 0;

  for (const content of geminiReq.contents || []) {
    const role: 'user' | 'assistant' = content.role === 'model' ? 'assistant' : 'user';
    const blocks: Array<Record<string, unknown>> = [];

    for (const p of content.parts || []) {
      if (p.thought) continue;
      if (typeof p.text === 'string' && p.text.length > 0) {
        blocks.push({ type: 'text', text: p.text });
      } else if (p.inlineData?.data && p.inlineData?.mimeType) {
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: p.inlineData.mimeType,
            data: p.inlineData.data,
          },
        });
      } else if (p.functionCall) {
        const id = p.functionCall.id || `toolu_${++toolCounter}`;
        const queue = pendingToolIdsByName.get(p.functionCall.name) || [];
        queue.push(id);
        pendingToolIdsByName.set(p.functionCall.name, queue);
        blocks.push({
          type: 'tool_use',
          id,
          name: p.functionCall.name,
          input: p.functionCall.args ?? {},
        });
      } else if (p.functionResponse) {
        const name = p.functionResponse.name || 'tool';
        const queue = pendingToolIdsByName.get(name);
        const toolUseId =
          p.functionResponse.id || (queue && queue.length > 0 ? queue.shift()! : `toolu_${++toolCounter}`);
        const contentStr =
          typeof p.functionResponse.response === 'string'
            ? p.functionResponse.response
            : JSON.stringify(p.functionResponse.response ?? {});
        blocks.push({
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: contentStr,
        });
      }
    }

    if (blocks.length === 0) continue;

    // Anthropic 要求相同 role 的连续消息合并
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  }

  const cfg = geminiReq.generationConfig;
  const maxTokens = typeof cfg?.maxOutputTokens === 'number' && cfg.maxOutputTokens > 0
    ? cfg.maxOutputTokens
    : 8192;

  const body: Record<string, unknown> = {
    model: upstreamModel,
    max_tokens: maxTokens,
    messages,
    stream,
  };

  if (systemText) {
    body.system = systemText;
  }
  if (typeof cfg?.temperature === 'number') body.temperature = cfg.temperature;
  if (typeof cfg?.topP === 'number') body.top_p = cfg.topP;
  if (Array.isArray(cfg?.stopSequences) && cfg.stopSequences.length > 0) {
    body.stop_sequences = cfg.stopSequences;
  }

  const tools: Array<Record<string, unknown>> = [];
  for (const t of geminiReq.tools || []) {
    for (const decl of t.functionDeclarations || []) {
      const rawParams = decl.parameters || decl.parametersJsonSchema || { type: 'object', properties: {} };
      const clonedParams = structuredClone(rawParams);
      fixSchema(clonedParams);
      tools.push({
        name: decl.name,
        description: decl.description || '',
        input_schema: clonedParams,
      });
    }
  }
  if (tools.length > 0) {
    body.tools = tools;
  }
  return thinkingLevel ? applyClaudeThinkingConfig(body, upstreamModel, thinkingLevel) : body;
}

/** 将 Anthropic 非流式响应转换为 Gemini GenerateContentResponse */
export function claudeResponseToGemini(resp: Record<string, unknown>): {
  gemini: Record<string, unknown>;
  usage: UsageTokens;
} {
  const blocks = Array.isArray(resp.content) ? (resp.content as Array<Record<string, unknown>>) : [];
  const parts: GeminiPart[] = [];

  for (const b of blocks) {
    if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.length > 0) {
      parts.push({ text: b.thinking, thought: true });
    } else if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) {
      parts.push({ text: b.text });
    } else if (b.type === 'tool_use' && typeof b.name === 'string') {
      parts.push({
        functionCall: {
          id: typeof b.id === 'string' ? b.id : undefined,
          name: b.name,
          args: b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {},
        },
      });
    }
  }

  const rawUsage = (resp.usage && typeof resp.usage === 'object' ? resp.usage : {}) as Record<string, unknown>;
  const inputTokens = Number(rawUsage.input_tokens || 0);
  const outputTokens = Number(rawUsage.output_tokens || 0);
  const totalTokens = inputTokens + outputTokens;

  const gemini: Record<string, unknown> = {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts,
        },
        finishReason: mapClaudeStopReason(typeof resp.stop_reason === 'string' ? resp.stop_reason : 'end_turn'),
      },
    ],
    usageMetadata: {
      promptTokenCount: inputTokens,
      candidatesTokenCount: outputTokens,
      totalTokenCount: totalTokens,
    },
  };

  return {
    gemini,
    usage: { inputTokens, outputTokens, totalTokens },
  };
}

/**
 * Anthropic 流式 SSE -> Gemini SSE 增量转换器。
 * 支持 text_delta、thinking_delta、tool_use + input_json_delta、message_start/message_delta usage。
 */
export class ClaudeStreamToGeminiConverter {
  private activeTools = new Map<number, { id?: string; name: string; jsonBuf: string }>();
  private usage: UsageTokens = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  private stopReason: string | undefined;
  private finished = false;

  getUsage(): UsageTokens {
    return { ...this.usage };
  }

  processEvent(eventType: string, dataStr: string): Array<Record<string, unknown>> {
    const trimmed = dataStr.trim();
    if (!trimmed) return [];

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return [];
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];

    const type = eventType || (typeof payload.type === 'string' ? payload.type : '');

    if (type === 'message_start') {
      const msg = (payload.message && typeof payload.message === 'object'
        ? payload.message
        : {}) as Record<string, unknown>;
      const u = (msg.usage && typeof msg.usage === 'object' ? msg.usage : {}) as Record<string, unknown>;
      if (typeof u.input_tokens === 'number') {
        this.usage.inputTokens = u.input_tokens;
        this.usage.totalTokens = this.usage.inputTokens + this.usage.outputTokens;
      }
      return [];
    }

    if (type === 'content_block_start') {
      const index = typeof payload.index === 'number' ? payload.index : 0;
      const block = (payload.content_block && typeof payload.content_block === 'object'
        ? payload.content_block
        : {}) as Record<string, unknown>;
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        const initialInput =
          block.input && typeof block.input === 'object' && Object.keys(block.input as object).length > 0
            ? JSON.stringify(block.input)
            : '';
        this.activeTools.set(index, {
          id: typeof block.id === 'string' ? block.id : undefined,
          name: block.name,
          jsonBuf: initialInput,
        });
      }
      return [];
    }

    if (type === 'content_block_delta') {
      const index = typeof payload.index === 'number' ? payload.index : 0;
      const delta = (payload.delta && typeof payload.delta === 'object'
        ? payload.delta
        : {}) as Record<string, unknown>;

      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
        return [
          {
            candidates: [
              {
                index: 0,
                content: { role: 'model', parts: [{ text: delta.text }] },
              },
            ],
          },
        ];
      }

      if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
        return [
          {
            candidates: [
              {
                index: 0,
                content: { role: 'model', parts: [{ text: delta.thinking, thought: true }] },
              },
            ],
          },
        ];
      }

      if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const tool = this.activeTools.get(index);
        if (tool) {
          tool.jsonBuf += delta.partial_json;
        }
      }
      return [];
    }

    if (type === 'content_block_stop') {
      const index = typeof payload.index === 'number' ? payload.index : 0;
      const tool = this.activeTools.get(index);
      if (tool) {
        this.activeTools.delete(index);
        return [
          {
            candidates: [
              {
                index: 0,
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        id: tool.id,
                        name: tool.name,
                        args: safeJsonParseObject(tool.jsonBuf),
                      },
                    },
                  ],
                },
              },
            ],
          },
        ];
      }
      return [];
    }

    if (type === 'message_delta') {
      const delta = (payload.delta && typeof payload.delta === 'object'
        ? payload.delta
        : {}) as Record<string, unknown>;
      if (typeof delta.stop_reason === 'string') {
        this.stopReason = delta.stop_reason;
      }
      const u = (payload.usage && typeof payload.usage === 'object' ? payload.usage : {}) as Record<string, unknown>;
      if (typeof u.output_tokens === 'number') {
        this.usage.outputTokens = u.output_tokens;
        this.usage.totalTokens = this.usage.inputTokens + this.usage.outputTokens;
      }
      return [];
    }

    if (type === 'message_stop') {
      return this.finish();
    }

    return [];
  }

  finish(): Array<Record<string, unknown>> {
    if (this.finished) return [];
    this.finished = true;
    const parts: GeminiPart[] = [];
    for (const [, tool] of Array.from(this.activeTools.entries()).sort((a, b) => a[0] - b[0])) {
      parts.push({
        functionCall: {
          id: tool.id,
          name: tool.name,
          args: safeJsonParseObject(tool.jsonBuf),
        },
      });
    }
    this.activeTools.clear();
    return [
      {
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts },
            finishReason: mapClaudeStopReason(this.stopReason || 'end_turn'),
          },
        ],
        usageMetadata: {
          promptTokenCount: this.usage.inputTokens,
          candidatesTokenCount: this.usage.outputTokens,
          totalTokenCount: this.usage.totalTokens,
        },
      },
    ];
  }
}
