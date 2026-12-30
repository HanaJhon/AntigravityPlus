import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppStore, createDefaultImageGenConfig } from '../src/core/store';
import { LogStore } from '../src/core/logStore';
import { AntigravityMcpConfigManager, MCP_IMAGE_SERVER_NAME } from '../src/core/mcpConfigManager';
import {
  detectNativeImageRequest,
  downloadImageAsBase64,
  executeImageGeneration,
  isImageSizeRejection,
  parseExtraParams,
  readInputImageFile,
  resolveEffectiveImageParams,
  resolveTierToPixelSize,
} from '../src/core/proxy/imageGen';
import type { ImageGenConfig, Relay } from '../src/shared/types';

// 1x1 有效透明 PNG 二进制数据
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const SAMPLE_PNG_BUF = Buffer.from(SAMPLE_PNG_BASE64, 'base64');

const serversToClose: http.Server[] = [];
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

function makeTempDir(prefix = 'agp-img-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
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

describe('Image parameter merging and extra params parsing', () => {
  it('applies default size/aspectRatio when request omits or sends auto, and prefers explicit request values', () => {
    const cfg: ImageGenConfig = {
      ...createDefaultImageGenConfig(),
      defaultSize: '2K',
      defaultAspectRatio: '16:9',
      extraParams: [
        { id: '1', key: 'quality', type: 'string', value: 'high' },
        { id: '2', key: 'steps', type: 'number', value: '28' },
        { id: '3', key: 'watermark', type: 'boolean', value: 'false' },
        { id: '4', key: 'meta', type: 'json', value: '{"seed":42,"tags":["cat"]}' },
      ],
    };

    const r1 = resolveEffectiveImageParams({}, cfg);
    expect(r1.size).toBe('2K');
    expect(r1.aspectRatio).toBe('16:9');
    expect(r1.extra).toEqual({
      quality: 'high',
      steps: 28,
      watermark: false,
      meta: { seed: 42, tags: ['cat'] },
    });

    const r2 = resolveEffectiveImageParams({ size: 'auto', aspectRatio: 'auto' }, cfg);
    expect(r2.size).toBe('2K');
    expect(r2.aspectRatio).toBe('16:9');

    const r3 = resolveEffectiveImageParams({ size: '1024x1024', aspectRatio: '1:1' }, cfg);
    expect(r3.size).toBe('1024x1024');
    expect(r3.aspectRatio).toBe('1:1');
  });

  it('throws clear Chinese errors for invalid number, boolean, or json extra params', () => {
    expect(() =>
      parseExtraParams([{ id: '1', key: 'steps', type: 'number', value: 'abc' }])
    ).toThrow(/不是有效数字/);
    expect(() =>
      parseExtraParams([{ id: '2', key: 'watermark', type: 'boolean', value: 'yes' }])
    ).toThrow(/true 或 false/);
    expect(() =>
      parseExtraParams([{ id: '3', key: 'meta', type: 'json', value: '{bad json' }])
    ).toThrow(/不是合法 JSON/);
  });

  it('detects native image requests without falsely matching normal chat requests', () => {
    expect(detectNativeImageRequest('/v1beta/models/imagen-3:predict', 'imagen-3', {})).toBe(true);
    expect(
      detectNativeImageRequest('/v1beta/models/gemini-2.5-flash:generateContent', 'gemini-2.5-flash', {
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
      })
    ).toBe(true);
    expect(
      detectNativeImageRequest('/v1beta/models/gemini-2.5-flash:generateContent', 'gemini-2.5-flash', {
        generationConfig: { imageConfig: { aspectRatio: '16:9' } },
      })
    ).toBe(true);
    expect(
      detectNativeImageRequest('/v1beta/models/gemini-3-pro-image:generateContent', 'gemini-3-pro-image', {})
    ).toBe(true);
    expect(
      detectNativeImageRequest('/v1beta/models/nano-banana-pro:generateContent', 'nano-banana-pro', {})
    ).toBe(true);

    // 普通对话请求绝不误拦截
    expect(
      detectNativeImageRequest('/v1beta/models/gemini-2.5-pro:streamGenerateContent', 'gemini-2.5-pro', {
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      })
    ).toBe(false);
    expect(
      detectNativeImageRequest('/v1beta/models/claude-sonnet-4-5:generateContent', 'claude-sonnet-4-5', {
        contents: [{ role: 'user', parts: [{ text: 'write code' }] }],
      })
    ).toBe(false);
  });
});

describe('Image URL download safety and toggle', () => {
  it('blocks non-http/https protocols like file:// and ftp://', async () => {
    await expect(downloadImageAsBase64('file:///C:/Windows/win.ini')).rejects.toThrow(/不允许下载非 http\/https/);
    await expect(downloadImageAsBase64('ftp://example.com/a.png')).rejects.toThrow(/不允许下载非 http\/https/);
  });

  it('downloads image URL to base64 when convertUrlToBase64 is true, and keeps raw URL when false', async () => {
    let downloadHits = 0;
    const mock = await startMockServer((req, res) => {
      if (req.method === 'GET' && req.url === '/sample.png') {
        downloadHits += 1;
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(SAMPLE_PNG_BUF);
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/images/generations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ url: `${mock.baseUrl}/sample.png` }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const relay: Relay = {
      id: 'r1',
      name: 'OpenAI Images Relay',
      protocol: 'openai',
      baseUrl: mock.baseUrl,
      apiKey: 'mock-img-secret-9999',
      enabled: true,
    };

    const saveDir = makeTempDir('agp-save-');
    const cfgOn: ImageGenConfig = {
      ...createDefaultImageGenConfig(),
      convertUrlToBase64: true,
      saveDir,
    };

    const resOn = await executeImageGeneration({
      relay,
      model: 'gpt-image-1',
      apiMode: 'openai-images',
      prompt: 'a cute cat',
      saveToDisk: true,
      config: cfgOn,
      allowLoopbackForTest: true,
    });
    expect(downloadHits).toBe(1);
    expect(resOn.images[0].base64Data).toBe(SAMPLE_PNG_BASE64);
    expect(resOn.images[0].mimeType).toBe('image/png');
    expect(resOn.images[0].savedPath && fs.existsSync(resOn.images[0].savedPath)).toBe(true);

    const cfgOff: ImageGenConfig = { ...cfgOn, convertUrlToBase64: false };
    const resOff = await executeImageGeneration({
      relay,
      model: 'gpt-image-1',
      apiMode: 'openai-images',
      prompt: 'a cute cat',
      saveToDisk: false,
      config: cfgOff,
      allowLoopbackForTest: true,
    });
    expect(downloadHits).toBe(1); // 未再次发起下载
    expect(resOff.images[0].base64Data).toBeUndefined();
    expect(resOff.images[0].url).toBe(`${mock.baseUrl}/sample.png`);
  });
});

describe('aspect_ratio rejection automatic fallback & three upstream protocols', () => {
  it('retries once without aspect_ratio when openai-images returns 400 rejecting aspect_ratio', async () => {
    const receivedPayloads: Array<Record<string, unknown>> = [];
    const mock = await startMockServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
        receivedPayloads.push(body);
        if ('aspect_ratio' in body) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unknown parameter: aspect_ratio' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] }));
      });
    });

    const relay: Relay = {
      id: 'r_oai',
      name: 'Fallback Relay',
      protocol: 'openai',
      baseUrl: mock.baseUrl,
      apiKey: 'mock-fallback-secret-1234',
      enabled: true,
    };

    const cfg: ImageGenConfig = {
      ...createDefaultImageGenConfig(),
      defaultSize: '1024x1024',
      defaultAspectRatio: '16:9',
      extraParams: [{ id: 'p1', key: 'watermark', type: 'boolean', value: 'false' }],
    };

    const result = await executeImageGeneration({
      relay,
      model: 'gpt-image-1',
      apiMode: 'openai-images',
      prompt: 'mountain sunrise',
      config: cfg,
    });

    expect(result.ok).toBe(true);
    expect(result.aspectRatioRetried).toBe(true);
    expect(receivedPayloads.length).toBe(2);
    expect(receivedPayloads[0].aspect_ratio).toBe('16:9');
    expect(receivedPayloads[0].watermark).toBe(false);
    expect(receivedPayloads[1].aspect_ratio).toBeUndefined();
    expect(receivedPayloads[1].size).toBe('1024x1024');
    expect(result.images[0].base64Data).toBe(SAMPLE_PNG_BASE64);
  });

  it('supports gemini-native, openai-images edits, and openai-chat protocols', async () => {
    let geminiBody: any = null;
    let editContentType = '';
    let editRawText = '';
    let chatBody: any = null;

    const mock = await startMockServer((req, res) => {
      if (req.method === 'GET' && req.url === '/chat-img.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(SAMPLE_PNG_BUF);
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (req.url?.includes(':generateContent')) {
          geminiBody = JSON.parse(raw.toString('utf-8'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      { text: 'Here is your image' },
                      { inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_BASE64 } },
                    ],
                  },
                },
              ],
            })
          );
          return;
        }
        if (req.url === '/v1/images/edits') {
          editContentType = String(req.headers['content-type'] || '');
          editRawText = raw.toString('utf-8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] }));
          return;
        }
        if (req.url === '/v1/chat/completions') {
          chatBody = JSON.parse(raw.toString('utf-8'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: `生成完成：\n![result](${mock.baseUrl}/chat-img.png)`,
                  },
                },
              ],
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const dataDir = makeTempDir('agp-proto-');
    const logStore = new LogStore(dataDir);
    const cfg: ImageGenConfig = {
      ...createDefaultImageGenConfig(),
      defaultSize: '2K',
      defaultAspectRatio: '4:3',
      convertUrlToBase64: true,
      saveDir: path.join(dataDir, 'images'),
    };

    // 1. gemini-native
    const gRelay: Relay = {
      id: 'rg',
      name: 'Gemini Img',
      protocol: 'gemini',
      baseUrl: mock.baseUrl,
      apiKey: 'mock-gemini-secret-key-9999',
      enabled: true,
    };
    const gRes = await executeImageGeneration({
      relay: gRelay,
      model: 'gemini-3-pro-image-preview',
      apiMode: 'auto',
      prompt: 'draw a tree',
      config: cfg,
      logStore,
      knownSecrets: [gRelay.apiKey],
    });
    expect(gRes.apiMode).toBe('gemini-native');
    expect(geminiBody.generationConfig.responseModalities).toEqual(['IMAGE', 'TEXT']);
    expect(geminiBody.generationConfig.imageConfig).toEqual({ imageSize: '2K', aspectRatio: '4:3' });
    expect(gRes.images[0].base64Data).toBe(SAMPLE_PNG_BASE64);

    // 2. openai-images edits (with local reference image)
    const refPath = path.join(dataDir, 'ref.png');
    fs.writeFileSync(refPath, SAMPLE_PNG_BUF);
    const inputImage = readInputImageFile(refPath);
    const oRelay: Relay = {
      id: 'ro',
      name: 'OpenAI Img',
      protocol: 'openai',
      baseUrl: mock.baseUrl,
      apiKey: 'mock-openai-img-secret-8888',
      enabled: true,
    };
    const editRes = await executeImageGeneration({
      relay: oRelay,
      model: 'gpt-image-1',
      apiMode: 'openai-images',
      prompt: 'add sunglasses',
      inputImage,
      config: cfg,
      logStore,
      knownSecrets: [oRelay.apiKey],
      allowLoopbackForTest: true,
    });
    expect(editContentType).toContain('multipart/form-data');
    expect(editRawText).toContain('name="image"');
    expect(editRawText).toContain('add sunglasses');
    expect(editRes.images[0].base64Data).toBe(SAMPLE_PNG_BASE64);

    // 3. openai-chat (Markdown URL -> downloaded to base64)
    const chatRes = await executeImageGeneration({
      relay: oRelay,
      model: 'flux-chat-wrapper',
      apiMode: 'openai-chat',
      prompt: 'cyberpunk street',
      config: cfg,
      logStore,
      knownSecrets: [oRelay.apiKey],
      allowLoopbackForTest: true,
    });
    expect(chatBody.model).toBe('flux-chat-wrapper');
    expect(chatBody.aspect_ratio).toBe('4:3');
    expect(chatRes.images[0].base64Data).toBe(SAMPLE_PNG_BASE64);

    // 日志记录与脱敏
    const logs = logStore.query();
    expect(logs.length).toBe(3);
    const rawLog = fs.readFileSync(logStore.logFilePath, 'utf-8');
    expect(rawLog).not.toContain(gRelay.apiKey);
    expect(rawLog).not.toContain(oRelay.apiKey);
  });
});

describe('MCP config manager lossless read/write & backup', () => {
  it('backs up mcp_config.json, preserves billion-context, installs and uninstalls cleanly', () => {
    const dir = makeTempDir('agp-mcp-');
    const mcpPath = path.join(dir, 'mcp_config.json');
    const backupDir = path.join(dir, 'backups');

    const initialConfig = {
      customTopField: 'keep-me',
      mcpServers: {
        'billion-context': {
          command: 'node',
          args: ['server.js'],
          env: { MODE: 'prod' },
        },
      },
    };
    fs.writeFileSync(mcpPath, JSON.stringify(initialConfig, null, 2), 'utf-8');

    const mgr = new AntigravityMcpConfigManager(mcpPath, backupDir);

    const beforeStatus = mgr.getStatus({ proxyPort: 17778, localToken: 'agp_token_1234567890' });
    expect(beforeStatus.installed).toBe(false);
    expect(beforeStatus.otherServers).toEqual(['billion-context']);

    // 一键接入
    const installed = mgr.install({ proxyPort: 17778, localToken: 'agp_token_1234567890' });
    expect(installed.backup).not.toBeNull();
    expect(fs.existsSync(installed.backup!.fullPath)).toBe(true);
    expect(installed.status.installed).toBe(true);
    expect(installed.status.synced).toBe(true);
    expect(installed.status.otherServers).toEqual(['billion-context']);

    const afterInstall = JSON.parse(fs.readFileSync(mcpPath, 'utf-8'));
    expect(afterInstall.customTopField).toBe('keep-me');
    expect(afterInstall.mcpServers['billion-context']).toEqual(initialConfig.mcpServers['billion-context']);
    expect(afterInstall.mcpServers[MCP_IMAGE_SERVER_NAME]).toEqual({
      serverUrl: 'http://127.0.0.1:17778/mcp/image',
      headers: { Authorization: 'Bearer agp_token_1234567890' },
      timeoutSeconds: 300,
      tools: { generate_image: { eager: true } },
    });

    // 端口变更后检测到未同步
    const driftStatus = mgr.getStatus({ proxyPort: 18888, localToken: 'agp_token_1234567890' });
    expect(driftStatus.installed).toBe(true);
    expect(driftStatus.synced).toBe(false);

    // 一键取消接入
    const uninstalled = mgr.uninstall({ proxyPort: 17778, localToken: 'agp_token_1234567890' });
    expect(uninstalled.backup).not.toBeNull();
    expect(uninstalled.status.installed).toBe(false);

    const afterUninstall = JSON.parse(fs.readFileSync(mcpPath, 'utf-8'));
    expect(afterUninstall.customTopField).toBe('keep-me');
    expect(afterUninstall.mcpServers['billion-context']).toEqual(initialConfig.mcpServers['billion-context']);
    expect(afterUninstall.mcpServers[MCP_IMAGE_SERVER_NAME]).toBeUndefined();
  });
});

describe('Backward-compatible AppStore migration', () => {
  it('migrates legacy app-data.json without imageGen while preserving all relays, profiles, and settings', () => {
    const dir = makeTempDir('agp-mig-');
    const legacyData = {
      version: 1,
      localToken: 'agp_legacy_token_1234567890',
      activeProfileId: 'profile_1',
      settings: {
        proxyPort: 17799,
        autoStartProxy: false,
        minimizeToTrayOnClose: true,
        antigravityExePath: 'C:\\Antigravity.exe',
        theme: 'dark',
      },
      relays: [
        {
          id: 'relay_legacy',
          name: '老中转站',
          protocol: 'openai',
          baseUrl: 'https://api.legacy.example.com',
          apiKey: 'mock-legacy-secret-1111',
          enabled: true,
        },
      ],
      profiles: [
        {
          id: 'builtin-official',
          name: '官方原版',
          isBuiltinOfficial: true,
          models: [],
        },
        {
          id: 'profile_1',
          name: '我的常用方案',
          defaultRelayId: 'relay_legacy',
          defaultModelId: 'gpt-4o',
          models: [{ modelId: 'gpt-4o', enabled: true, relayId: 'relay_legacy' }],
        },
      ],
    };
    fs.writeFileSync(path.join(dir, 'app-data.json'), JSON.stringify(legacyData, null, 2), 'utf-8');

    const store = new AppStore(dir);
    const data = store.getData();
    expect(data.relays.length).toBe(1);
    expect(data.relays[0].name).toBe('老中转站');
    expect(data.profiles.length).toBe(2);
    expect(data.settings.proxyPort).toBe(17799);
    expect(data.settings.theme).toBe('dark');
    expect(data.imageGen).toBeDefined();
    expect(data.imageGen.convertUrlToBase64).toBe(true);
    expect(data.imageGen.native.enabled).toBe(false);
    expect(data.imageGen.mcp.followNative).toBe(true);

    // 绑定中转站后删除该中转站，悬空引用应自动清理
    store.updateImageGen({
      native: { enabled: true, relayId: 'relay_legacy', model: 'gpt-image-1', apiMode: 'auto' },
    });
    expect(store.getImageGen().native.relayId).toBe('relay_legacy');
    store.deleteRelay('relay_legacy');
    expect(store.getImageGen().native.relayId).toBeUndefined();
  });
});

describe('Nano Banana 3 tier pixel resolution, size fallback, and Gemini Markdown image compatibility', () => {
  it('resolves official Nano Banana 3 tier x aspectRatio table accurately and ignores non-tier values', () => {
    expect(resolveTierToPixelSize('8K', '16:9')).toBe('10880x6120');
    expect(resolveTierToPixelSize('8K')).toBe('8192x8192');
    expect(resolveTierToPixelSize('4K', '9:16')).toBe('3060x5440');
    expect(resolveTierToPixelSize('2k', '21:9')).toBe('3061x1312');
    expect(resolveTierToPixelSize('1K', '1:8')).toBe('352x2816');
    expect(resolveTierToPixelSize('8K', '16:10')).toBe('8192x8192');
    expect(resolveTierToPixelSize('1024x1024', '16:9')).toBeUndefined();
    expect(resolveTierToPixelSize('auto', '1:1')).toBeUndefined();

    expect(isImageSizeRejection(429, '{"error":{"code":"invalid_image_size","message":"size 必须是 auto 或 WIDTHxHEIGHT"}}')).toBe(true);
    expect(isImageSizeRejection(400, 'invalid size parameter')).toBe(true);
    expect(isImageSizeRejection(429, 'rate limit exceeded')).toBe(false);
    expect(isImageSizeRejection(500, 'invalid_image_size')).toBe(false);
  });

  it('auto-converts 8K + 16:9 to 10880x6120 and retries once when openai-images returns HTTP 429 invalid_image_size', async () => {
    const receivedPayloads: Array<Record<string, unknown>> = [];
    const mock = await startMockServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
        receivedPayloads.push(body);
        if (body.size === '8K') {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                code: 'invalid_image_size',
                message: 'size 必须是 auto 或 WIDTHxHEIGHT',
              },
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] }));
      });
    });

    const relay: Relay = {
      id: 'r_nb3',
      name: 'Strict OpenAI Relay',
      protocol: 'openai',
      baseUrl: mock.baseUrl,
      apiKey: 'mock-nb3-secret-5555',
      enabled: true,
    };

    const cfg: ImageGenConfig = {
      ...createDefaultImageGenConfig(),
      defaultSize: '8K',
      defaultAspectRatio: '16:9',
    };

    const res = await executeImageGeneration({
      relay,
      model: 'gemini-3-pro-image-preview',
      apiMode: 'openai-images',
      prompt: 'futuristic skyline at dusk',
      config: cfg,
    });

    expect(res.ok).toBe(true);
    expect(receivedPayloads.length).toBe(2);
    expect(receivedPayloads[0].size).toBe('8K');
    expect(receivedPayloads[0].aspect_ratio).toBe('16:9');
    expect(receivedPayloads[1].size).toBe('10880x6120');
    expect(res.images[0].base64Data).toBe(SAMPLE_PNG_BASE64);
  });

  it('reports accurate size-parameter error instead of quota/rate-limit message when HTTP 429 invalid_image_size persists', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'invalid_image_size',
            message: 'size 必须是 auto 或 WIDTHxHEIGHT，不支持 10880x6120',
          },
        })
      );
    });

    const relay: Relay = {
      id: 'r_nb3_fail',
      name: 'Always Reject Size Relay',
      protocol: 'openai',
      baseUrl: mock.baseUrl,
      apiKey: 'mock-nb3-fail-6666',
      enabled: true,
    };

    const cfg: ImageGenConfig = {
      ...createDefaultImageGenConfig(),
      defaultSize: '8K',
      defaultAspectRatio: '16:9',
    };

    await expect(
      executeImageGeneration({
        relay,
        model: 'gemini-3-pro-image-preview',
        apiMode: 'openai-images',
        prompt: 'test size rejection',
        config: cfg,
      })
    ).rejects.toThrow(/生图尺寸参数不被该中转站支持/);
  });

  it('extracts embedded Markdown data-URI images from Gemini native parts[0].text while keeping caption text', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: `生成完成：\n![generated image](data:image/png;base64,${SAMPLE_PNG_BASE64})`,
                  },
                ],
              },
            },
          ],
        })
      );
    });

    const relay: Relay = {
      id: 'r_gem_md',
      name: 'Gemini Markdown Relay',
      protocol: 'gemini',
      baseUrl: mock.baseUrl,
      apiKey: 'mock-markdown-relay-key-8888',
      enabled: true,
    };

    const res = await executeImageGeneration({
      relay,
      model: 'gemini-3-pro-image-preview',
      apiMode: 'gemini-native',
      prompt: 'a serene lake',
      config: createDefaultImageGenConfig(),
    });

    expect(res.ok).toBe(true);
    expect(res.images.length).toBe(1);
    expect(res.images[0].mimeType).toBe('image/png');
    expect(res.images[0].base64Data).toBe(SAMPLE_PNG_BASE64);
    expect(res.text).toBe('生成完成：');
  });
});
