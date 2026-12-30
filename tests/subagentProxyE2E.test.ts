import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppStore } from '../src/core/store';
import { LogStore } from '../src/core/logStore';
import { LocalProxyServer } from '../src/core/proxy/server';

interface MockServerHandle {
  url: string;
  requests: Array<{ path: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

function startMockServer(
  handler: (
    req: http.IncomingMessage,
    body: Record<string, unknown>,
    res: http.ServerResponse
  ) => void
): Promise<MockServerHandle> {
  return new Promise((resolve, reject) => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        let parsed: Record<string, unknown> = {};
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          parsed = {};
        }
        requests.push({ path: req.url || '', body: parsed });
        handler(req, parsed, res);
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

function parseSseDataObjects(rawSse: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of rawSse.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    out.push(JSON.parse(payload) as Record<string, unknown>);
  }
  return out;
}

describe('LocalProxyServer - 子智能体跨协议实时改道与日志打标 E2E', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('主对话走 Gemini 主站，通用子智能体跨协议改道 OpenAI（含流式工具调用），调研子智能体改道 Claude，且免重启即时生效', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-subagent-e2e-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // 1. Mock Gemini 主站
    const mockGemini = await startMockServer((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: '来自 Gemini 主站的回答' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
        })}\n\n`
      );
      res.end();
    });
    cleanups.push(() => mockGemini.close());

    // 2. Mock OpenAI 子智能体站（流式返回文本 + tool_call）
    const mockOpenAI = await startMockServer((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { role: 'assistant', content: '执行子任务中' } }],
        })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_exec_1',
                    type: 'function',
                    function: { name: 'run_command', arguments: '{"cmd":"npm test"}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
        })}\n\n`
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cleanups.push(() => mockOpenAI.close());

    // 3. Mock Claude 调研子智能体站（流式返回文本 + tool_use）
    const mockClaude = await startMockServer((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: { usage: { input_tokens: 22 } },
        })}\n\n`
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        })}\n\n`
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '正在检索代码' },
        })}\n\n`
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_read_1', name: 'read_file', input: {} },
        })}\n\n`
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"Path":"README.md"}' },
        })}\n\n`
      );
      res.write(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 14 },
        })}\n\n`
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
    });
    cleanups.push(() => mockClaude.close());

    // 4. 配置 Store 与本地代理
    const store = new AppStore(tmpDir);
    const logStore = new LogStore(tmpDir);

    const rMain = store.upsertRelay({
      name: 'Gemini 主站',
      protocol: 'gemini',
      baseUrl: mockGemini.url,
      apiKey: 'secret-gemini-main',
      enabled: true,
    });
    const rOpenAI = store.upsertRelay({
      name: 'OpenAI 子站',
      protocol: 'openai',
      baseUrl: mockOpenAI.url,
      apiKey: 'secret-openai-sub',
      enabled: true,
    });
    const rClaude = store.upsertRelay({
      name: 'Claude 调研站',
      protocol: 'claude',
      baseUrl: mockClaude.url,
      apiKey: 'secret-claude-sub',
      enabled: true,
    });

    const profile = store.upsertProfile({
      name: '测试主方案',
      defaultRelayId: rMain.id,
      defaultModelId: 'gemini-4-neon',
      models: [{ modelId: 'gemini-4-neon', enabled: true, relayId: rMain.id }],
    });
    store.setActiveProfileId(profile.id);

    store.setSubagentRouting({
      enabled: true,
      defaultTarget: { enabled: true, relayId: rOpenAI.id, model: 'gpt-5.4' },
      roles: {
        self: { enabled: false, relayId: '', model: '' },
        research: { enabled: true, relayId: rClaude.id, model: 'claude-sonnet-4.6' },
        browser: { enabled: false, relayId: '', model: '' },
      },
    });

    const proxy = new LocalProxyServer(store, logStore);
    const status = await proxy.start(0);
    cleanups.push(async () => {
      await proxy.stop();
    });

    const token = store.getData().localToken;
    const sendStream = async (body: Record<string, unknown>) => {
      const resp = await fetch(
        `${status.listenUrl}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': token,
          },
          body: JSON.stringify(body),
        }
      );
      expect(resp.status).toBe(200);
      return parseSseDataObjects(await resp.text());
    };

    // 请求 A：主对话（含 <USER_REQUEST>）→ 走 Gemini 主站
    const mainEvents = await sendStream({
      contents: [{ role: 'user', parts: [{ text: '<USER_REQUEST>你好主对话</USER_REQUEST>' }] }],
    });
    expect(mockGemini.requests).toHaveLength(1);
    expect(JSON.stringify(mainEvents)).toContain('来自 Gemini 主站的回答');

    // 请求 B：通用/执行子智能体 → 走默认子智能体 OpenAI 站（gpt-5.4）并支持流式工具调用
    const selfEvents = await sendStream({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: '<SYSTEM_MESSAGE>\n[Message] sender=parent-uuid-123 content=执行测试\n</SYSTEM_MESSAGE>',
            },
          ],
        },
      ],
      tools: [
        {
          functionDeclarations: [
            { name: 'read_file', description: 'read', parameters: { type: 'OBJECT', properties: {} } },
            { name: 'write_file', description: 'write', parameters: { type: 'OBJECT', properties: {} } },
            { name: 'run_command', description: 'run', parameters: { type: 'OBJECT', properties: {} } },
          ],
        },
      ],
    });
    expect(mockOpenAI.requests).toHaveLength(1);
    expect(mockOpenAI.requests[0].body.model).toBe('gpt-5.4');
    const selfText = JSON.stringify(selfEvents);
    expect(selfText).toContain('执行子任务中');
    expect(selfText).toContain('"functionCall"');
    expect(selfText).toContain('"name":"run_command"');

    // 请求 C：调研子智能体（只读工具）→ 命中角色覆盖 Claude 站（claude-sonnet-4.6）
    const researchEvents = await sendStream({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: '<SYSTEM_MESSAGE>\n[Message] sender=parent-uuid-123 content=调研代码\n</SYSTEM_MESSAGE>',
            },
          ],
        },
      ],
      tools: [
        {
          functionDeclarations: [
            { name: 'read_file', description: 'read', parameters: { type: 'OBJECT', properties: {} } },
            { name: 'grep_search', description: 'grep', parameters: { type: 'OBJECT', properties: {} } },
          ],
        },
      ],
    });
    expect(mockClaude.requests).toHaveLength(1);
    expect(mockClaude.requests[0].body.model).toBe('claude-sonnet-4.6');
    const researchText = JSON.stringify(researchEvents);
    expect(researchText).toContain('正在检索代码');
    expect(researchText).toContain('"name":"read_file"');

    // 请求 D：免重启热关闭总开关 → 下一次子智能体立即回退主站
    store.setSubagentRouting({
      ...store.getSubagentRouting(),
      enabled: false,
    });
    await sendStream({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: '<SYSTEM_MESSAGE>\n[Message] sender=parent-uuid-123 content=关闭后测试\n</SYSTEM_MESSAGE>',
            },
          ],
        },
      ],
      tools: [{ functionDeclarations: [{ name: 'run_command', parameters: { type: 'OBJECT', properties: {} } }] }],
    });
    expect(mockGemini.requests).toHaveLength(2);
    expect(mockOpenAI.requests).toHaveLength(1);

    // 校验日志来源打标与模型映射记录（query 返回倒序，按时间正序反转核对）
    const logs = logStore.query({ limit: 10 }).reverse();
    expect(logs).toHaveLength(4);

    expect(logs[0].requestSource).toBe('main');
    expect(logs[0].modelId).toBe('gemini-4-neon');
    expect(logs[0].upstreamModelId).toBe('gemini-4-neon');

    expect(logs[1].requestSource).toBe('subagent:self');
    expect(logs[1].modelId).toBe('gemini-4-neon');
    expect(logs[1].upstreamModelId).toBe('gpt-5.4');
    expect(logs[1].relayId).toBe(rOpenAI.id);

    expect(logs[2].requestSource).toBe('subagent:research');
    expect(logs[2].modelId).toBe('gemini-4-neon');
    expect(logs[2].upstreamModelId).toBe('claude-sonnet-4.6');
    expect(logs[2].relayId).toBe(rClaude.id);

    expect(logs[3].requestSource).toBe('subagent:self');
    expect(logs[3].relayId).toBe(rMain.id);
    expect(logs[3].upstreamModelId).toBe('gemini-4-neon');
  });
});
