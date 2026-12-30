import { Relay, RelayTestResult } from '../shared/types';
import { buildUpstreamUrl, friendlyErrorMessage, redactSecrets } from '../shared/redact';
import { readStreamToBuffer, requestUpstreamWithSingleRetry } from './proxy/upstreamHttp';

/** 从中转站拉取模型列表（免额度） */
export async function fetchRelayModels(
  relay: Pick<Relay, 'protocol' | 'baseUrl' | 'apiKey'>
): Promise<{ ok: boolean; latencyMs: number; models: string[]; message: string }> {
  const start = Date.now();
  const secrets = [relay.apiKey];

  let url = '';
  const headers: Record<string, string> = {};

  if (relay.protocol === 'gemini') {
    url = buildUpstreamUrl(relay.baseUrl, 'gemini', '/v1beta/models');
    headers['x-goog-api-key'] = relay.apiKey;
    headers['Authorization'] = `Bearer ${relay.apiKey}`;
  } else if (relay.protocol === 'openai') {
    url = buildUpstreamUrl(relay.baseUrl, 'openai', '/v1/models');
    headers['Authorization'] = `Bearer ${relay.apiKey}`;
  } else {
    url = buildUpstreamUrl(relay.baseUrl, 'claude', '/v1/models');
    headers['x-api-key'] = relay.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  }

  try {
    const { res } = await requestUpstreamWithSingleRetry({
      url,
      method: 'GET',
      headers,
      timeoutMs: 25_000,
    });
    const latencyMs = Date.now() - start;
    const status = res.statusCode || 0;
    const rawText = (await readStreamToBuffer(res, 8 * 1024 * 1024)).toString('utf-8');

    if (status !== 200) {
      return {
        ok: false,
        latencyMs,
        models: [],
        message: `${friendlyErrorMessage(status)} ${redactSecrets(rawText.slice(0, 180), secrets)}`.trim(),
      };
    }

    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    let models: string[] = [];

    if (relay.protocol === 'gemini' && Array.isArray(parsed.models)) {
      models = (parsed.models as Array<Record<string, unknown>>)
        .map((m) => String(m.name || '').replace(/^models\//, '').trim())
        .filter(Boolean);
    } else if (Array.isArray(parsed.data)) {
      models = (parsed.data as Array<Record<string, unknown>>)
        .map((m) => String(m.id || '').trim())
        .filter(Boolean);
    }

    const unique = Array.from(new Set(models));
    return {
      ok: true,
      latencyMs,
      models: unique,
      message: `连接正常（${latencyMs}ms），获取到 ${unique.length} 个可用模型`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      models: [],
      message: friendlyErrorMessage(err, secrets),
    };
  }
}

/**
 * 体检中转站：
 * - 默认仅做免额度模型列表检查
 * - 当 includeToolCall=true 时，额外发起一次带 `get_time` 工具声明的测试请求（会消耗极少量额度）
 */
export async function testRelay(
  relay: Pick<Relay, 'protocol' | 'baseUrl' | 'apiKey'>,
  options: { includeToolCall?: boolean; testModel?: string } = {}
): Promise<RelayTestResult> {
  const listRes = await fetchRelayModels(relay);
  const secrets = [relay.apiKey];

  if (!options.includeToolCall) {
    return {
      ok: listRes.ok,
      latencyMs: listRes.latencyMs,
      modelCount: listRes.models.length,
      models: listRes.models,
      modelListOk: listRes.ok,
      modelListMessage: listRes.message,
      toolCallChecked: false,
      summary: listRes.message,
    };
  }

  const targetModel = options.testModel?.trim() || listRes.models[0];
  if (!targetModel) {
    return {
      ok: false,
      latencyMs: listRes.latencyMs,
      modelCount: listRes.models.length,
      models: listRes.models,
      modelListOk: listRes.ok,
      modelListMessage: listRes.message,
      toolCallChecked: true,
      toolCallOk: false,
      toolCallMessage: '未指定测试模型且未能从模型列表获取到模型，无法进行工具调用测试',
      summary: '模型列表为空，无法执行工具调用测试',
    };
  }

  const start = Date.now();
  try {
    let url = '';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    let payload: Record<string, unknown> = {};

    if (relay.protocol === 'gemini') {
      url = buildUpstreamUrl(
        relay.baseUrl,
        'gemini',
        `/v1beta/models/${encodeURIComponent(targetModel)}:generateContent`
      );
      headers['x-goog-api-key'] = relay.apiKey;
      headers['Authorization'] = `Bearer ${relay.apiKey}`;
      payload = {
        contents: [{ role: 'user', parts: [{ text: 'Please call the get_time tool right now.' }] }],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_time',
                description: 'Get current local time',
                parameters: { type: 'object', properties: {} },
              },
            ],
          },
        ],
        generationConfig: { maxOutputTokens: 128 },
      };
    } else if (relay.protocol === 'openai') {
      url = buildUpstreamUrl(relay.baseUrl, 'openai', '/v1/chat/completions');
      headers['Authorization'] = `Bearer ${relay.apiKey}`;
      payload = {
        model: targetModel,
        messages: [{ role: 'user', content: 'Please call the get_time tool right now.' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_time',
              description: 'Get current local time',
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
        max_tokens: 128,
        stream: false,
      };
    } else {
      url = buildUpstreamUrl(relay.baseUrl, 'claude', '/v1/messages');
      headers['x-api-key'] = relay.apiKey;
      headers['anthropic-version'] = '2023-06-01';
      payload = {
        model: targetModel,
        max_tokens: 128,
        messages: [{ role: 'user', content: 'Please call the get_time tool right now.' }],
        tools: [
          {
            name: 'get_time',
            description: 'Get current local time',
            input_schema: { type: 'object', properties: {} },
          },
        ],
        stream: false,
      };
    }

    const { res } = await requestUpstreamWithSingleRetry({
      url,
      method: 'POST',
      headers,
      body: Buffer.from(JSON.stringify(payload), 'utf-8'),
      timeoutMs: 45_000,
    });
    const latencyMs = Date.now() - start;
    const status = res.statusCode || 0;
    const rawText = (await readStreamToBuffer(res, 4 * 1024 * 1024)).toString('utf-8');

    if (status !== 200) {
      const msg = `${friendlyErrorMessage(status)} ${redactSecrets(rawText.slice(0, 180), secrets)}`.trim();
      return {
        ok: false,
        latencyMs,
        modelCount: listRes.models.length,
        models: listRes.models,
        modelListOk: listRes.ok,
        modelListMessage: listRes.message,
        toolCallChecked: true,
        toolCallOk: false,
        toolCallMessage: `工具调用测试失败：${msg}`,
        summary: `工具调用测试失败：${msg}`,
      };
    }

    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    let hasToolCall = false;

    if (relay.protocol === 'gemini') {
      const cands = Array.isArray(parsed.candidates) ? (parsed.candidates as Array<Record<string, unknown>>) : [];
      for (const c of cands) {
        const content = (c.content && typeof c.content === 'object' ? c.content : {}) as Record<string, unknown>;
        const parts = Array.isArray(content.parts) ? (content.parts as Array<Record<string, unknown>>) : [];
        if (parts.some((p) => p.functionCall)) hasToolCall = true;
      }
    } else if (relay.protocol === 'openai') {
      const choices = Array.isArray(parsed.choices) ? (parsed.choices as Array<Record<string, unknown>>) : [];
      for (const ch of choices) {
        const msg = (ch.message && typeof ch.message === 'object' ? ch.message : {}) as Record<string, unknown>;
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) hasToolCall = true;
      }
    } else {
      const blocks = Array.isArray(parsed.content) ? (parsed.content as Array<Record<string, unknown>>) : [];
      if (blocks.some((b) => b.type === 'tool_use')) hasToolCall = true;
    }

    const toolCallMessage = hasToolCall
      ? `工具调用测试通过（${latencyMs}ms，模型 ${targetModel} 正常返回工具调用）`
      : `模型 ${targetModel} 返回了纯文本而未触发工具调用，可能无法驱动 Antigravity 终端/文件工具`;

    return {
      ok: listRes.ok && hasToolCall,
      latencyMs,
      modelCount: listRes.models.length,
      models: listRes.models,
      modelListOk: listRes.ok,
      modelListMessage: listRes.message,
      toolCallChecked: true,
      toolCallOk: hasToolCall,
      toolCallMessage,
      summary: hasToolCall ? `体检全部通过（${latencyMs}ms）` : toolCallMessage,
    };
  } catch (err) {
    const msg = friendlyErrorMessage(err, secrets);
    return {
      ok: false,
      latencyMs: Date.now() - start,
      modelCount: listRes.models.length,
      models: listRes.models,
      modelListOk: listRes.ok,
      modelListMessage: listRes.message,
      toolCallChecked: true,
      toolCallOk: false,
      toolCallMessage: `工具调用测试异常：${msg}`,
      summary: `工具调用测试异常：${msg}`,
    };
  }
}
