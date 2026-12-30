import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppStore } from '../src/core/store';
import { LogStore } from '../src/core/logStore';
import { LocalProxyServer } from '../src/core/proxy/server';
import { testRelay } from '../src/core/relayTester';
import { requestUpstreamWithSingleRetry } from '../src/core/proxy/upstreamHttp';

const serversToClose: http.Server[] = [];
const proxiesToClose: LocalProxyServer[] = [];
const tmpDirs: string[] = [];

function startMockServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      serversToClose.push(server);
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-e2e-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const p of proxiesToClose.splice(0)) {
    await p.stop();
  }
  for (const s of serversToClose.splice(0)) {
    await new Promise<void>((r) => {
      s.close(() => r());
      s.closeAllConnections?.();
    });
  }
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Single disconnect retry', () => {
  it('retries exactly once when upstream drops connection before headers', async () => {
    let attempts = 0;
    const { baseUrl } = await startMockServer((_req, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.socket?.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    const { res, retried } = await requestUpstreamWithSingleRetry({
      url: `${baseUrl}/test`,
      method: 'GET',
      headers: {},
    });
    expect(res.statusCode).toBe(200);
    expect(retried).toBe(true);
    expect(attempts).toBe(2);
  });

  it('does not retry infinitely if upstream drops twice', async () => {
    let attempts = 0;
    const { baseUrl } = await startMockServer((_req, res) => {
      attempts += 1;
      res.socket?.destroy();
    });

    await expect(
      requestUpstreamWithSingleRetry({
        url: `${baseUrl}/fail`,
        method: 'GET',
        headers: {},
      })
    ).rejects.toThrow();
    expect(attempts).toBe(2);
  });
});

describe('End-to-end multi-protocol proxy & relay tester', () => {
  it('routes Gemini/OpenAI/Claude streams, fixes schema, enforces auth, redacts keys, and passes relay tests', async () => {
    let geminiReceivedBody: any = null;
    const mockGemini = await startMockServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1beta/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro' }] }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        geminiReceivedBody = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (req.url?.includes(':streamGenerateContent')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: 'Hello from Gemini' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
            })}\n\n`
          );
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { name: 'get_time', args: {} } }],
                  },
                },
              ],
            })
          );
        }
      });
    });

    const mockOpenAI = await startMockServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hi OpenAI ' } }] })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }] } }],
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_time', arguments: '{}' } }],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            })
          );
        }
      });
    });

    const mockClaude = await startMockServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`event: message_start\ndata: ${JSON.stringify({ message: { usage: { input_tokens: 30 } } })}\n\n`);
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({ index: 0, delta: { type: 'text_delta', text: 'Hi Claude' } })}\n\n`
          );
          res.write(
            `event: content_block_start\ndata: ${JSON.stringify({
              index: 1,
              content_block: { type: 'tool_use', id: 'tu_9', name: 'get_time', input: {} },
            })}\n\n`
          );
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              index: 1,
              delta: { type: 'input_json_delta', partial_json: '{"tz":"UTC"}' },
            })}\n\n`
          );
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ index: 1 })}\n\n`);
          res.write(
            `event: message_delta\ndata: ${JSON.stringify({ delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } })}\n\n`
          );
          res.write(`event: message_stop\ndata: {}\n\n`);
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              content: [{ type: 'tool_use', id: 'tu_1', name: 'get_time', input: {} }],
              stop_reason: 'tool_use',
            })
          );
        }
      });
    });

    const dataDir = makeTempDir();
    const store = new AppStore(dataDir);
    const logStore = new LogStore(dataDir);
    const secretGemini = 'mock-gemini-secret-1111';
    const secretOpenAI = 'mock-openai-secret-2222';
    const secretClaude = 'mock-claude-secret-3333';

    const rGemini = store.upsertRelay({
      name: 'Mock Gemini',
      protocol: 'gemini',
      baseUrl: mockGemini.baseUrl,
      apiKey: secretGemini,
      enabled: true,
    });
    const rOpenAI = store.upsertRelay({
      name: 'Mock OpenAI',
      protocol: 'openai',
      baseUrl: mockOpenAI.baseUrl,
      apiKey: secretOpenAI,
      enabled: true,
    });
    const rClaude = store.upsertRelay({
      name: 'Mock Claude',
      protocol: 'claude',
      baseUrl: mockClaude.baseUrl,
      apiKey: secretClaude,
      enabled: true,
    });

    const profile = store.upsertProfile({
      name: '三协议混搭测试',
      defaultRelayId: rGemini.id,
      defaultModelId: 'gemini-2.5-pro',
      models: [
        { modelId: 'gemini-2.5-pro', enabled: true, relayId: rGemini.id },
        { modelId: 'gpt-4o-mini', enabled: true, relayId: rOpenAI.id },
        { modelId: 'claude-sonnet-4-5', enabled: true, relayId: rClaude.id },
      ],
    });
    store.setActiveProfileId(profile.id);

    const proxy = new LocalProxyServer(store, logStore);
    proxiesToClose.push(proxy);
    const status = await proxy.start(0); // 随机端口
    const base = status.listenUrl;
    const token = store.getData().localToken;

    // 1. /healthz
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(204);

    // 2. 无令牌返回 401
    const unauth = await fetch(`${base}/v1beta/models`);
    expect(unauth.status).toBe(401);

    // 3. /v1beta/models 带正确令牌
    const modelsRes = await fetch(`${base}/v1beta/models`, { headers: { 'x-goog-api-key': token } });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { models: Array<{ name: string }> };
    expect(modelsJson.models.map((m) => m.name)).toEqual([
      'models/gemini-2.5-pro',
      'models/gpt-4o-mini',
      'models/claude-sonnet-4-5',
    ]);

    // 4. Gemini 流式 + Schema 修复
    const gRes = await fetch(`${base}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        tools: [
          {
            functionDeclarations: [
              { name: 't1', parameters: { type: 'OBJECT', properties: { items: { type: 'ARRAY', maxItems: '5' } } } },
            ],
          },
        ],
      }),
    });
    expect(gRes.status).toBe(200);
    const gText = await gRes.text();
    expect(gText).toContain('Hello from Gemini');
    expect(geminiReceivedBody.tools[0].functionDeclarations[0].parameters.properties.items.maxItems).toBe(5);
    expect(geminiReceivedBody.tools[0].functionDeclarations[0].parameters.properties.items.type).toBe('array');

    // 5. OpenAI 流式 + functionCall
    const oRes = await fetch(`${base}/v1beta/models/gpt-4o-mini:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'time?' }] }],
        tools: [{ functionDeclarations: [{ name: 'get_time', parameters: { type: 'object', properties: {} } }] }],
      }),
    });
    expect(oRes.status).toBe(200);
    const oText = await oRes.text();
    expect(oText).toContain('Hi OpenAI');
    expect(oText).toContain('"functionCall"');
    expect(oText).toContain('"get_time"');

    // 6. Claude 流式 + functionCall
    const cRes = await fetch(`${base}/v1beta/models/claude-sonnet-4-5:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'time?' }] }],
        tools: [{ functionDeclarations: [{ name: 'get_time', parameters: { type: 'object', properties: {} } }] }],
      }),
    });
    expect(cRes.status).toBe(200);
    const cText = await cRes.text();
    expect(cText).toContain('Hi Claude');
    expect(cText).toContain('"functionCall"');
    expect(cText).toContain('"get_time"');

    // 7. 日志统计与脱敏检查
    const summary = logStore.getSummary();
    expect(summary.today.requests).toBe(3);
    expect(summary.today.totalTokens).toBe(15 + 30 + 45);
    const rawLogFile = fs.readFileSync(logStore.logFilePath, 'utf-8');
    expect(rawLogFile).not.toContain(secretGemini);
    expect(rawLogFile).not.toContain(secretOpenAI);
    expect(rawLogFile).not.toContain(secretClaude);

    // 8. 三协议中转站体检（含工具调用）
    const tGemini = await testRelay(rGemini, { includeToolCall: true });
    const tOpenAI = await testRelay(rOpenAI, { includeToolCall: true });
    const tClaude = await testRelay(rClaude, { includeToolCall: true });
    expect(tGemini.ok && tGemini.toolCallOk).toBe(true);
    expect(tOpenAI.ok && tOpenAI.toolCallOk).toBe(true);
    expect(tClaude.ok && tClaude.toolCallOk).toBe(true);
  });
});

async function setupRegressionProxy(
  protocol: 'gemini' | 'openai' | 'claude',
  handler: http.RequestListener
) {
  const { baseUrl } = await startMockServer(handler);
  const dir = makeTempDir();
  const store = new AppStore(dir);
  const logStore = new LogStore(dir);
  const relay = store.upsertRelay({ name: protocol, protocol, baseUrl, apiKey: 'test-key', enabled: true });
  const profile = store.upsertProfile({
    name: 'Stream regression', defaultRelayId: relay.id, defaultModelId: 'test-model',
    models: [{ modelId: 'test-model', enabled: true, relayId: relay.id }],
  });
  store.setActiveProfileId(profile.id);
  const proxy = new LocalProxyServer(store, logStore);
  proxiesToClose.push(proxy);
  const { listenUrl } = await proxy.start(0);
  return {
    logStore,
    request: (stream = true, signal?: AbortSignal) => fetch(
      `${listenUrl}/v1beta/models/test-model:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
      {
        method: 'POST',
        headers: { 'x-goog-api-key': store.getData().localToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        signal,
      }
    ),
  };
}

const protocols = ['gemini', 'openai', 'claude'] as const;
const unicodeText = '中文🙂';

function sseText(protocol: typeof protocols[number], text: string): string {
  const event = protocol === 'gemini'
    ? { candidates: [{ content: { role: 'model', parts: [{ text }] } }] }
    : protocol === 'openai'
      ? { choices: [{ delta: { content: text } }] }
      : { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
  return `${protocol === 'claude' ? 'event: content_block_delta\r\n' : ''}data: ${JSON.stringify(event)}\r\n\r\n`;
}

it.each(protocols)('preserves split UTF-8 and processes terminal %s SSE usage without a newline', async (protocol) => {
  const upstreamText = sseText(protocol, unicodeText);
  const bytes = Buffer.from(upstreamText);
  const han = bytes.indexOf(Buffer.from('中'));
  const emoji = bytes.indexOf(Buffer.from('🙂'));
  const terminal = protocol === 'gemini'
    ? 'data: {"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":3,"totalTokenCount":5}}'
    : protocol === 'openai'
      ? 'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}'
      : 'event: message_start\ndata: {"message":{"usage":{"input_tokens":2}}}\n\nevent: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}';
  const { request, logStore } = await setupRegressionProxy(protocol, (req, res) => {
    req.socket.setNoDelay(true);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(bytes.subarray(0, han + 1));
    const timer = setTimeout(() => {
      res.write(bytes.subarray(han + 1, emoji + 2));
      const end = setTimeout(() => {
        res.write(bytes.subarray(emoji + 2));
        res.end(terminal);
      }, 30);
      res.once('close', () => clearTimeout(end));
    }, 30);
    res.once('close', () => clearTimeout(timer));
  });

  const body = await (await request()).text();
  expect(body).toContain(unicodeText);
  expect(body).not.toContain('\uFFFD');
  expect(logStore.query()).toMatchObject([{ inputTokens: 2, outputTokens: 3, totalTokens: 5, ok: true }]);
});

it.each(protocols)('destroys the %s upstream when the downstream aborts mid-stream', async (protocol) => {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  const { request, logStore } = await setupRegressionProxy(protocol, (_req, res) => {
    res.once('close', markClosed);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sseText(protocol, 'first chunk'));
  });
  const controller = new AbortController();
  const reader = (await request(true, controller.signal)).body!.getReader();
  expect(Buffer.from((await reader.read()).value!).toString()).toContain('first chunk');
  controller.abort();
  await expect(reader.read()).rejects.toHaveProperty('name', 'AbortError');
  await closed;
  expect(logStore.query()).toEqual([]);
}, 3500);

it('passes large non-stream Gemini responses through without collecting their usage', async () => {
  const usageMetadata = { promptTokenCount: 12, totalTokenCount: 12 };
  let text = 'small中文🙂';
  const { request, logStore } = await setupRegressionProxy('gemini', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text, usageMetadata }));
  });
  expect(await (await request(false)).json()).toEqual({ text, usageMetadata });
  text = '测'.repeat(700_000); // More than 2 MiB of bytes, but fewer than 2M UTF-16 units.
  expect(await (await request(false)).json()).toEqual({ text, usageMetadata });
  expect(logStore.query()).toMatchObject([{ totalTokens: 0, ok: true }, { totalTokens: 12, ok: true }]);
});

it('rejects a pre-aborted upstream request without opening a connection', async () => {
  let requested = false;
  const { baseUrl } = await startMockServer((_req, res) => { requested = true; res.end(); });
  await expect(requestUpstreamWithSingleRetry({
    url: baseUrl, method: 'GET', headers: {}, signal: AbortSignal.abort(),
  })).rejects.toHaveProperty('code', 'ABORT_ERR');
  expect(requested).toBe(false);
});

it('terminates the downstream if upstream truncates an already-started stream', async () => {
  const { request, logStore } = await setupRegressionProxy('openai', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sseText('openai', 'before truncation'));
    const timer = setTimeout(() => res.destroy(), 50);
    res.once('close', () => clearTimeout(timer));
  });
  const response = await request();
  expect(response.status).toBe(200);
  await expect(response.text()).rejects.toThrow();
  expect(logStore.query()).toMatchObject([{ statusCode: 502, ok: false }]);
}, 3500);

it('skips non-object log records while retaining valid legacy entries', () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'requests.jsonl'), 'null\n[]\n42\n{"id":"legacy","ok":true}\n');
  const logStore = new LogStore(dir);
  expect(logStore.query({ requestSource: 'main' })).toEqual([{ id: 'legacy', ok: true }]);
  expect(logStore.getSummary().total.requests).toBe(1);
});
