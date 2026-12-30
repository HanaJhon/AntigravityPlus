import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppStore } from '../src/core/store';
import { LogStore } from '../src/core/logStore';
import { LocalProxyServer } from '../src/core/proxy/server';

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const SAMPLE_PNG_BUF = Buffer.from(SAMPLE_PNG_BASE64, 'base64');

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

function makeTempDir(prefix = 'agp-imge2e-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

describe('End-to-end native image interception & MCP /mcp/image server', () => {
  it('intercepts native image requests (:generateContent, :streamGenerateContent, :predict) while keeping normal chat intact', async () => {
    let chatHits = 0;
    let imageGenHits = 0;

    // 模拟普通对话上游（Gemini）
    const mockChat = await startMockServer((req, res) => {
      chatHits += 1;
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'Normal chat reply' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
        })
      );
    });

    // 模拟 OpenAI Images 生图上游（返回 URL，触发本地代理自动下载转 base64）
    const mockImage = await startMockServer((req, res) => {
      if (req.method === 'GET' && req.url === '/generated.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(SAMPLE_PNG_BUF);
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/images/generations') {
        imageGenHits += 1;
        req.resume();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ url: `${mockImage.baseUrl}/generated.png` }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dataDir = makeTempDir();
    const saveDir = path.join(dataDir, 'saved-images');
    const store = new AppStore(dataDir);
    const logStore = new LogStore(dataDir);

    const chatSecret = 'mock-chat-secret-token-1111';
    const imgSecret = 'mock-image-e2e-secret-2222';

    const rChat = store.upsertRelay({
      name: 'Chat Relay',
      protocol: 'gemini',
      baseUrl: mockChat.baseUrl,
      apiKey: chatSecret,
      enabled: true,
    });
    const rImg = store.upsertRelay({
      name: 'Image Relay',
      protocol: 'openai',
      baseUrl: mockImage.baseUrl,
      apiKey: imgSecret,
      enabled: true,
    });

    const profile = store.upsertProfile({
      name: '对话+生图联调方案',
      defaultRelayId: rChat.id,
      defaultModelId: 'gemini-2.5-pro',
      models: [{ modelId: 'gemini-2.5-pro', enabled: true, relayId: rChat.id }],
    });
    store.setActiveProfileId(profile.id);

    store.updateImageGen({
      native: {
        enabled: true,
        relayId: rImg.id,
        model: 'gpt-image-1',
        apiMode: 'openai-images',
      },
      defaultSize: '1024x1024',
      defaultAspectRatio: '1:1',
      convertUrlToBase64: true,
      saveDir,
    });

    const proxy = new LocalProxyServer(store, logStore, { allowLoopbackImageDownloadForTest: true });
    proxiesToClose.push(proxy);
    const status = await proxy.start(0);
    const base = status.listenUrl;
    const token = store.getData().localToken;

    // 1. 原生生图 :generateContent（带 responseModalities: ["IMAGE"]）
    const g1 = await fetch(`${base}/v1beta/models/gemini-3-pro-image:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: '画一只戴草帽的橘猫' }] }],
        generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
      }),
    });
    expect(g1.status).toBe(200);
    const g1Json = (await g1.json()) as any;
    expect(g1Json.candidates[0].content.parts[0].inlineData.mimeType).toBe('image/png');
    expect(g1Json.candidates[0].content.parts[0].inlineData.data).toBe(SAMPLE_PNG_BASE64);

    // 2. 原生生图 :streamGenerateContent?alt=sse
    const g2 = await fetch(`${base}/v1beta/models/gemini-3-pro-image:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: '一只蓝猫' }] }],
        generationConfig: { responseModalities: ['IMAGE'] },
      }),
    });
    expect(g2.status).toBe(200);
    expect(g2.headers.get('content-type')).toContain('text/event-stream');
    const g2Text = await g2.text();
    expect(g2Text).toContain('data: ');
    expect(g2Text).toContain(SAMPLE_PNG_BASE64);

    // 3. 原生生图 :predict
    const g3 = await fetch(`${base}/v1beta/models/imagen-3.0-generate-002:predict`, {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instances: [{ prompt: 'sunset beach' }],
        parameters: { sampleCount: 1, aspectRatio: '16:9' },
      }),
    });
    expect(g3.status).toBe(200);
    const g3Json = (await g3.json()) as any;
    expect(g3Json.predictions[0].bytesBase64Encoded).toBe(SAMPLE_PNG_BASE64);
    expect(g3Json.predictions[0].mimeType).toBe('image/png');

    // 4. 普通对话请求不受生图拦截影响
    const chatRes = await fetch(`${base}/v1beta/models/gemini-2.5-pro:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: '你好，请做个自我介绍' }] }],
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as any;
    expect(chatJson.candidates[0].content.parts[0].text).toBe('Normal chat reply');

    expect(imageGenHits).toBe(3);
    expect(chatHits).toBe(1);

    // 5. 日志脱敏校验
    const rawLog = fs.readFileSync(logStore.logFilePath, 'utf-8');
    expect(rawLog).not.toContain(chatSecret);
    expect(rawLog).not.toContain(imgSecret);
    expect(logStore.query().length).toBe(4);
  });

  it('serves standard MCP Streamable HTTP on /mcp/image with auth, tools/list, text-to-image and image-edit', async () => {
    let generationsHits = 0;
    let editsHits = 0;

    const mockUpstream = await startMockServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/v1/images/generations') {
          generationsHits += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] }));
          return;
        }
        if (req.url === '/v1/images/edits') {
          editsHits += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const dataDir = makeTempDir('agp-mcpe2e-');
    const saveDir = path.join(dataDir, 'mcp-out');
    const store = new AppStore(dataDir);
    const logStore = new LogStore(dataDir);
    const secret = 'mock-mcp-secret-3333';

    const relay = store.upsertRelay({
      name: 'MCP Image Relay',
      protocol: 'openai',
      baseUrl: mockUpstream.baseUrl,
      apiKey: secret,
      enabled: true,
    });

    store.updateImageGen({
      mcp: {
        enabled: true,
        followNative: false,
        relayId: relay.id,
        model: 'gpt-image-1',
        apiMode: 'openai-images',
      },
      defaultSize: '1024x1024',
      convertUrlToBase64: true,
      saveDir,
    });

    const proxy = new LocalProxyServer(store, logStore, { allowLoopbackImageDownloadForTest: true });
    proxiesToClose.push(proxy);
    const status = await proxy.start(0);
    const mcpUrl = `${status.listenUrl}/mcp/image`;
    const token = store.getData().localToken;

    // 1. 无令牌 -> 401
    const unauth = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(unauth.status).toBe(401);

    // 2. initialize
    const initRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as any;
    expect(initJson.result.serverInfo.name).toBe('antigravity-plus-image');
    expect(initJson.result.capabilities.tools).toBeDefined();

    // 3. notifications/initialized -> 202
    const notifRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    // 4. tools/list
    const listRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as any;
    expect(listJson.result.tools.map((t: any) => t.name)).toEqual(['generate_image']);
    expect(listJson.result.tools[0].inputSchema.required).toEqual(['prompt']);

    // 5. tools/call 文生图
    const genRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'generate_image',
          arguments: { prompt: 'a golden retriever puppy', size: '1024x1024' },
        },
      }),
    });
    expect(genRes.status).toBe(200);
    const genJson = (await genRes.json()) as any;
    expect(genJson.result.isError).toBe(false);
    expect(genJson.result.content[0].type).toBe('text');
    expect(genJson.result.content[0].text).toContain(saveDir);
    expect(genJson.result.content[1]).toEqual({
      type: 'image',
      data: SAMPLE_PNG_BASE64,
      mimeType: 'image/png',
    });

    const savedFiles1 = fs.readdirSync(saveDir).filter((f) => f.endsWith('.png'));
    expect(savedFiles1.length).toBe(1);
    const savedBytes = fs.readFileSync(path.join(saveDir, savedFiles1[0]));
    expect(savedBytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // 6. tools/call 带 input_image_path 改图
    const refFile = path.join(saveDir, savedFiles1[0]);
    const editRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'generate_image',
          arguments: {
            prompt: 'add a red scarf to the puppy',
            input_image_path: refFile,
          },
        },
      }),
    });
    expect(editRes.status).toBe(200);
    const editJson = (await editRes.json()) as any;
    expect(editJson.result.isError).toBe(false);
    expect(editJson.result.content[1].type).toBe('image');

    expect(generationsHits).toBe(1);
    expect(editsHits).toBe(1);
    expect(fs.readdirSync(saveDir).filter((f) => f.endsWith('.png')).length).toBe(2);

    const rawLog = fs.readFileSync(logStore.logFilePath, 'utf-8');
    expect(rawLog).not.toContain(secret);
  });
});
