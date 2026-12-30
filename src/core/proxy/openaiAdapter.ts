import { fixSchema } from './schemaFix';
import type { ThinkingLevel } from '../../shared/thinkingCatalog';

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response?: unknown; id?: string };
}

export interface GeminiContent {
  role?: string;
  parts?: GeminiPart[];
}

export interface GeminiRequest {
  systemInstruction?: { parts?: GeminiPart[] };
  contents?: GeminiContent[];
  tools?: Array<{
    functionDeclarations?: Array<{
      name: string;
      description?: string;
      parameters?: Record<string, unknown>;
      parametersJsonSchema?: Record<string, unknown>;
    }>;
  }>;
  generationConfig?: {
    temperature?: number;
    topP?: number;
    maxOutputTokens?: number;
    stopSequences?: string[];
  };
}

export interface UsageTokens {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

function extractTextFromParts(parts?: GeminiPart[]): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text!)
    .join('');
}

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

export function mapOpenAIFinishReason(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  switch (reason) {
    case 'stop':
    case 'tool_calls':
    case 'function_call':
      return 'STOP';
    case 'length':
      return 'MAX_TOKENS';
    case 'content_filter':
      return 'SAFETY';
    default:
      return 'STOP';
  }
}

/** 将 Gemini genai 请求转换为 OpenAI /v1/chat/completions 请求体 */
export function geminiToOpenAIRequest(
  geminiReq: GeminiRequest,
  upstreamModel: string,
  stream: boolean,
  thinkingLevel?: ThinkingLevel
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];

  const systemText = extractTextFromParts(geminiReq.systemInstruction?.parts);
  if (systemText) {
    messages.push({ role: 'system', content: systemText });
  }

  // 记录最近的 functionCall 产生的 id，以便将同名的 functionResponse 关联到 tool_call_id
  const pendingCallIdsByName = new Map<string, string[]>();
  let callCounter = 0;

  for (const content of geminiReq.contents || []) {
    const role = content.role === 'model' ? 'assistant' : 'user';
    const parts = Array.isArray(content.parts) ? content.parts : [];

    if (role === 'assistant') {
      const textParts: string[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];

      for (const p of parts) {
        if (p.thought) continue;
        if (typeof p.text === 'string' && p.text.length > 0) {
          textParts.push(p.text);
        } else if (p.functionCall) {
          const callId = p.functionCall.id || `call_${++callCounter}`;
          const queue = pendingCallIdsByName.get(p.functionCall.name) || [];
          queue.push(callId);
          pendingCallIdsByName.set(p.functionCall.name, queue);
          toolCalls.push({
            id: callId,
            type: 'function',
            function: {
              name: p.functionCall.name,
              arguments: JSON.stringify(p.functionCall.args ?? {}),
            },
          });
        }
      }

      const msg: Record<string, unknown> = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
      };
      if (toolCalls.length > 0) {
        msg.tool_calls = toolCalls;
      }
      messages.push(msg);
      continue;
    }

    // user / tool 响应拆分
    const toolResults: Array<Record<string, unknown>> = [];
    const userContentParts: Array<Record<string, unknown>> = [];

    for (const p of parts) {
      if (p.functionResponse) {
        const name = p.functionResponse.name || 'tool';
        const queue = pendingCallIdsByName.get(name);
        const callId = p.functionResponse.id || (queue && queue.length > 0 ? queue.shift()! : `call_${++callCounter}`);
        const respContent =
          typeof p.functionResponse.response === 'string'
            ? p.functionResponse.response
            : JSON.stringify(p.functionResponse.response ?? {});
        toolResults.push({
          role: 'tool',
          tool_call_id: callId,
          content: respContent,
        });
      } else if (typeof p.text === 'string') {
        userContentParts.push({ type: 'text', text: p.text });
      } else if (p.inlineData?.data && p.inlineData?.mimeType) {
        userContentParts.push({
          type: 'image_url',
          image_url: {
            url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}`,
          },
        });
      }
    }

    for (const tr of toolResults) {
      messages.push(tr);
    }

    if (userContentParts.length > 0) {
      const onlyText = userContentParts.every((c) => c.type === 'text');
      messages.push({
        role: 'user',
        content: onlyText
          ? userContentParts.map((c) => String(c.text || '')).join('')
          : userContentParts,
      });
    }
  }

  const body: Record<string, unknown> = {
    model: upstreamModel,
    messages,
    stream,
  };

  if (stream) {
    body.stream_options = { include_usage: true };
  }

  const cfg = geminiReq.generationConfig;
  if (cfg) {
    if (typeof cfg.temperature === 'number') body.temperature = cfg.temperature;
    if (typeof cfg.topP === 'number') body.top_p = cfg.topP;
    if (typeof cfg.maxOutputTokens === 'number') body.max_tokens = cfg.maxOutputTokens;
    if (Array.isArray(cfg.stopSequences) && cfg.stopSequences.length > 0) {
      body.stop = cfg.stopSequences;
    }
  }

  const tools: Array<Record<string, unknown>> = [];
  for (const t of geminiReq.tools || []) {
    for (const decl of t.functionDeclarations || []) {
      const rawParams = decl.parameters || decl.parametersJsonSchema || { type: 'object', properties: {} };
      const clonedParams = structuredClone(rawParams);
      fixSchema(clonedParams);
      tools.push({
        type: 'function',
        function: {
          name: decl.name,
          description: decl.description || '',
          parameters: clonedParams,
        },
      });
    }
  }
  if (tools.length > 0) {
    body.tools = tools;
  }
  const level = thinkingLevel || (geminiReq.generationConfig as any)?.thinkingConfig?.thinkingLevel?.toLowerCase();
  if (level && level !== 'off') body.reasoning_effort = level === 'max' || level === 'xhigh' ? 'high' : level;

  return body;
}

/** 将 OpenAI 非流式响应转换为 Gemini GenerateContentResponse */
export function openAIResponseToGemini(resp: Record<string, unknown>): {
  gemini: Record<string, unknown>;
  usage: UsageTokens;
} {
  const choices = Array.isArray(resp.choices) ? (resp.choices as Array<Record<string, unknown>>) : [];
  const first = choices[0] || {};
  const msg = (first.message && typeof first.message === 'object' ? first.message : {}) as Record<string, unknown>;
  const parts: GeminiPart[] = [];

  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0) {
    parts.push({ text: msg.reasoning_content, thought: true });
  }
  if (typeof msg.content === 'string' && msg.content.length > 0) {
    parts.push({ text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
      const fn = (tc.function && typeof tc.function === 'object' ? tc.function : {}) as Record<string, unknown>;
      if (typeof fn.name === 'string') {
        parts.push({
          functionCall: {
            id: typeof tc.id === 'string' ? tc.id : undefined,
            name: fn.name,
            args: safeJsonParseObject(typeof fn.arguments === 'string' ? fn.arguments : '{}'),
          },
        });
      }
    }
  }

  const rawUsage = (resp.usage && typeof resp.usage === 'object' ? resp.usage : {}) as Record<string, unknown>;
  const inputTokens = Number(rawUsage.prompt_tokens || 0);
  const outputTokens = Number(rawUsage.completion_tokens || 0);
  const totalTokens = Number(rawUsage.total_tokens || inputTokens + outputTokens);

  const gemini: Record<string, unknown> = {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts,
        },
        finishReason: mapOpenAIFinishReason(typeof first.finish_reason === 'string' ? first.finish_reason : 'stop'),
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
 * OpenAI 流式 SSE -> Gemini SSE 增量转换器。
 * - 实时输出文本与 reasoning_content（thought: true）
 * - 缓存并拼接分片到达的 delta.tool_calls，在 finish_reason 或流结束时发出完整 functionCall
 * - 记录最终 usage
 */
export class OpenAIStreamToGeminiConverter {
  private toolCalls = new Map<number, { id?: string; name: string; argsText: string }>();
  private usage: UsageTokens = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  private flushedTools = false;
  private finished = false;

  getUsage(): UsageTokens {
    return { ...this.usage };
  }

  /** 处理一条来自 OpenAI SSE 的 data JSON 字符串（不含 "data: " 前缀） */
  processDataLine(dataStr: string): Array<Record<string, unknown>> {
    const trimmed = dataStr.trim();
    if (!trimmed) return [];
    if (trimmed === '[DONE]') {
      return this.finish();
    }

    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return [];
    }

    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) return [];

    const out: Array<Record<string, unknown>> = [];

    if (chunk.usage && typeof chunk.usage === 'object') {
      const u = chunk.usage as Record<string, unknown>;
      const inputTokens = Number(u.prompt_tokens || 0);
      const outputTokens = Number(u.completion_tokens || 0);
      const totalTokens = Number(u.total_tokens || inputTokens + outputTokens);
      this.usage = { inputTokens, outputTokens, totalTokens };
    }

    const choices = Array.isArray(chunk.choices) ? (chunk.choices as Array<Record<string, unknown>>) : [];
    const first = choices[0];

    if (!first) {
      // 某些中转站会在最后一条仅含 usage 的 chunk 里返回空 choices
      if (chunk.usage) {
        out.push({
          usageMetadata: {
            promptTokenCount: this.usage.inputTokens,
            candidatesTokenCount: this.usage.outputTokens,
            totalTokenCount: this.usage.totalTokens,
          },
        });
      }
      return out;
    }

    const delta = (first.delta && typeof first.delta === 'object' ? first.delta : {}) as Record<string, unknown>;
    const parts: GeminiPart[] = [];

    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
      parts.push({ text: delta.reasoning_content, thought: true });
    }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      parts.push({ text: delta.content });
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls as Array<Record<string, unknown>>) {
        if (!tc || typeof tc !== 'object' || Array.isArray(tc)) continue;
        const index = typeof tc.index === 'number' ? tc.index : 0;
        const acc = this.toolCalls.get(index) || { name: '', argsText: '' };
        if (typeof tc.id === 'string' && tc.id) acc.id = tc.id;
        const fn = (tc.function && typeof tc.function === 'object' ? tc.function : {}) as Record<string, unknown>;
        if (typeof fn.name === 'string' && fn.name) acc.name += fn.name;
        if (typeof fn.arguments === 'string' && fn.arguments) acc.argsText += fn.arguments;
        this.toolCalls.set(index, acc);
      }
    }

    const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason : null;

    if (finishReason) {
      if (!this.flushedTools && this.toolCalls.size > 0) {
        for (const [, tc] of Array.from(this.toolCalls.entries()).sort((a, b) => a[0] - b[0])) {
          if (tc.name) {
            parts.push({
              functionCall: {
                id: tc.id,
                name: tc.name,
                args: safeJsonParseObject(tc.argsText),
              },
            });
          }
        }
        this.flushedTools = true;
      }
      this.finished = true;
      const ev: Record<string, unknown> = {
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts },
            finishReason: mapOpenAIFinishReason(finishReason),
          },
        ],
      };
      if (this.usage.totalTokens > 0 || this.usage.inputTokens > 0 || this.usage.outputTokens > 0) {
        ev.usageMetadata = {
          promptTokenCount: this.usage.inputTokens,
          candidatesTokenCount: this.usage.outputTokens,
          totalTokenCount: this.usage.totalTokens,
        };
      }
      out.push(ev);
      return out;
    }

    if (parts.length > 0) {
      out.push({
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts },
          },
        ],
      });
    }

    return out;
  }

  finish(): Array<Record<string, unknown>> {
    if (this.finished && this.flushedTools) return [];
    const parts: GeminiPart[] = [];
    if (!this.flushedTools && this.toolCalls.size > 0) {
      for (const [, tc] of Array.from(this.toolCalls.entries()).sort((a, b) => a[0] - b[0])) {
        if (tc.name) {
          parts.push({
            functionCall: {
              id: tc.id,
              name: tc.name,
              args: safeJsonParseObject(tc.argsText),
            },
          });
        }
      }
      this.flushedTools = true;
    }
    if (parts.length === 0 && this.finished) return [];
    this.finished = true;
    return [
      {
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts },
            finishReason: 'STOP',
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
