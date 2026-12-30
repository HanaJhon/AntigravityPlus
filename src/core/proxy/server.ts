import crypto from 'node:crypto';
import http from 'node:http';
import { AppStore } from '../store';
import { LogStore } from '../logStore';
import { Profile, ProxyStatus, Relay, RequestSource } from '../../shared/types';
import { friendlyErrorMessage } from '../../shared/redact';
import {
  detectSubagentRequest,
  getRequestSourceFromDetection,
  resolveSubagentRoute,
} from './subagentRouter';
import { forwardGemini, forwardConverted } from './streamForwarders';
import { handleMcpImageRequest } from './mcpImageEndpoint';
import { readRequestBody, writeJsonError } from './proxyHttp';
import { parseThinkingVariantModelId, getModelThinkingSpec, ThinkingLevel } from '../../shared/thinkingCatalog';
import {
  buildNativeGeminiImageResponse,
  detectNativeImageRequest,
  executeImageGeneration,
  extractNativeImageRequestParams,
  resolveEffectiveTarget,
} from './imageGen';

const GENERATION_ROUTE_RE = /^\/v1beta\/models\/([A-Za-z0-9._-]+):(streamGenerateContent|generateContent|predict)$/;

function timingSafeMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf-8');
  const b = Buffer.from(expected, 'utf-8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class LocalProxyServer {
  private server: http.Server | null = null;
  private listeningPort = 0;
  private lastError: string | undefined;

  private readonly allowLoopbackImageDownloadForTest: boolean;

  constructor(
    private readonly store: AppStore,
    private readonly logStore: LogStore,
    options?: { allowLoopbackImageDownloadForTest?: boolean }
  ) { this.allowLoopbackImageDownloadForTest = options?.allowLoopbackImageDownloadForTest === true; }

  getStatus(): ProxyStatus {
    const active = this.store.getActiveProfile();
    const port = this.server?.listening ? this.listeningPort : this.store.getData().settings.proxyPort;
    return {
      running: Boolean(this.server?.listening),
      port,
      listenUrl: `http://127.0.0.1:${port}`,
      error: this.lastError,
      activeProfileId: active.id,
      activeProfileName: active.name,
    };
  }

  /** 启动本地代理；传入 port=0 时由操作系统分配随机端口（用于测试） */
  async start(portOverride?: number): Promise<ProxyStatus> {
    if (this.server?.listening) {
      return this.getStatus();
    }
    const targetPort = portOverride !== undefined ? portOverride : this.store.getData().settings.proxyPort;
    this.lastError = undefined;

    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        const msg = friendlyErrorMessage(err, this.store.getKnownSecrets());
        writeJsonError(res, 502, msg);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', (err: NodeJS.ErrnoException) => {
        this.lastError = friendlyErrorMessage(err, this.store.getKnownSecrets());
        reject(new Error(this.lastError));
      });
      server.listen(targetPort, '127.0.0.1', () => {
        const addr = server.address();
        this.listeningPort = typeof addr === 'object' && addr ? addr.port : targetPort;
        this.server = server;
        resolve();
      });
    });

    return this.getStatus();
  }

  async stop(): Promise<ProxyStatus> {
    if (!this.server) return this.getStatus();
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
    return this.getStatus();
  }

  async restart(portOverride?: number): Promise<ProxyStatus> {
    await this.stop();
    return this.start(portOverride);
  }

  private authenticate(req: http.IncomingMessage): boolean {
    const expected = this.store.getData().localToken;
    if (!expected) return false;
    const xKey = typeof req.headers['x-goog-api-key'] === 'string' ? req.headers['x-goog-api-key'].trim() : '';
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    return timingSafeMatch(xKey, expected) || timingSafeMatch(bearer, expected);
  }

  private resolveRoute(modelId: string): { relay: Relay; upstreamModelId: string; profile: Profile; thinkingLevel?: ThinkingLevel } {
    const data = this.store.getData();
    const profile = this.store.getActiveProfile();
    if (profile.isBuiltinOfficial) throw Object.assign(new Error('当前处于「官方原版」方案，请先切换到中转站情景方案'), { statusCode: 503 });
    const parsed = parseThinkingVariantModelId(modelId);
    const modelCfg = profile.models.find((m) => m.modelId === modelId) || (parsed ? profile.models.find((m) => m.modelId === parsed.baseModelId) : undefined);
    const routeModelId = modelCfg?.modelId || (parsed && getModelThinkingSpec(parsed.baseModelId).known ? parsed.baseModelId : modelId);
    const relayId = modelCfg?.relayId || profile.defaultRelayId;
    if (!relayId) throw Object.assign(new Error(`模型「${modelId}」未绑定中转站，且当前方案未设置默认中转站`), { statusCode: 502 });
    const relay = data.relays.find((r) => r.id === relayId);
    if (!relay) throw Object.assign(new Error(`找不到模型「${modelId}」绑定的中转站，请在「模型与分流」重新选择`), { statusCode: 502 });
    if (!relay.enabled) throw Object.assign(new Error(`中转站「${relay.name}」已被停用，请先启用或更换中转站`), { statusCode: 503 });
    return { relay, upstreamModelId: modelCfg?.upstreamModelId?.trim() || routeModelId, profile, thinkingLevel: parsed?.level || modelCfg?.thinkingLevel };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    // 1. 健康检查
    if (method === 'GET' && pathname === '/healthz') {
      res.writeHead(204, { Connection: 'close' });
      res.end();
      return;
    }

    // 2. 令牌鉴权
    if (!this.authenticate(req)) {
      writeJsonError(res, 401, '本地代理鉴权失败：请通过 Antigravity++ 重新应用当前情景方案');
      return;
    }

    // 3. 模型列表（返回当前方案启用的模型）
    if (method === 'GET' && pathname === '/v1beta/models') {
      const profile = this.store.getActiveProfile();
      const models = profile.models
        .filter((m) => m.enabled)
        .map((m) => ({
          name: `models/${m.modelId}`,
          displayName: m.modelId,
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
        }));
      const body = Buffer.from(JSON.stringify({ models }), 'utf-8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(body.length),
        Connection: 'close',
      });
      res.end(body);
      return;
    }

    // 3.5 内置 MCP 生图工具 Streamable HTTP 端点（已通过上方本地令牌鉴权）
    if (pathname === '/mcp/image') {
      await handleMcpImageRequest(req, res, method, this.store, this.logStore);
      return;
    }

    // 4. 生成/流式生成/预测路由
    const match = method === 'POST' ? GENERATION_ROUTE_RE.exec(pathname) : null;
    if (!match) {
      writeJsonError(res, 404, `不支持的接口路径：${pathname}`);
      return;
    }

    const modelId = match[1];
    const action = match[2];
    const isStream = action === 'streamGenerateContent';
    const isPredict = action === 'predict';
    const altSse = urlObj.searchParams.get('alt') === 'sse';
    const startMs = Date.now();

    let rawBody: Buffer;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode || 400;
      writeJsonError(res, code, friendlyErrorMessage(err, this.store.getKnownSecrets()));
      return;
    }

    // 4.5 原生生图请求拦截改道（仅当「生图设置」启用原生生图时拦截；普通对话完全不受影响）
    let parsedBodyForDetect: Record<string, unknown> | null = null;
    if (rawBody.length > 0) {
      try {
        const tmp = JSON.parse(rawBody.toString('utf-8'));
        if (tmp && typeof tmp === 'object' && !Array.isArray(tmp)) {
          parsedBodyForDetect = tmp as Record<string, unknown>;
        }
      } catch {
        // 非 JSON 交由后续原样透传或报错
      }
    }

    const imageGenConfig = this.store.getData().imageGen;
    if (imageGenConfig.native.enabled && detectNativeImageRequest(pathname, modelId, parsedBodyForDetect)) {
      await this.handleNativeImageRequest({
        res,
        pathname,
        modelId,
        isStream,
        isPredict,
        parsedBody: parsedBodyForDetect || {},
      });
      return;
    }

    if (isPredict) {
      writeJsonError(res, 404, '收到 :predict 生图请求，但尚未在「生图设置」中启用 Antigravity 原生生图拦截');
      return;
    }

    const storeData = this.store.getData();
    const subagentDetection = detectSubagentRequest(parsedBodyForDetect);
    const requestSource: RequestSource = getRequestSourceFromDetection(subagentDetection);
    const subagentRoute = resolveSubagentRoute(
      subagentDetection,
      storeData.subagentRouting,
      storeData.relays
    );

    let relay: Relay;
    let upstreamModelId: string;
    let thinkingLevel: ThinkingLevel | undefined;
    if (subagentRoute) {
      relay = subagentRoute.relay;
      upstreamModelId = subagentRoute.upstreamModelId;
      thinkingLevel = subagentRoute.thinkingLevel || parseThinkingVariantModelId(modelId)?.level;
    } else {
      try {
        const route = this.resolveRoute(modelId);
        relay = route.relay;
        upstreamModelId = route.upstreamModelId;
        thinkingLevel = route.thinkingLevel;
      } catch (err) {
        const code = (err as { statusCode?: number }).statusCode || 502;
        const msg = friendlyErrorMessage(err, this.store.getKnownSecrets());
        writeJsonError(res, code, msg);
        return;
      }
    }

    const knownSecrets = this.store.getKnownSecrets();
    const abortController = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const forward = relay.protocol === 'gemini' ? forwardGemini : forwardConverted;
      await forward({
        relay,
        modelId,
        upstreamModelId,
        requestSource,
        isStream,
        altSse,
        rawBody,
        res,
        startMs,
        knownSecrets,
        signal: abortController.signal,
        thinkingLevel,
      }, this.logStore);
    } catch (err) {
      if (abortController.signal.aborted || res.destroyed) return;
      const friendly = friendlyErrorMessage(err, knownSecrets);
      this.logStore.append(
        {
          modelId,
          upstreamModelId,
          relayId: relay.id,
          relayName: relay.name,
          protocol: relay.protocol,
          stream: isStream,
          statusCode: 502,
          ok: false,
          retried: false,
          durationMs: Date.now() - startMs,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          requestSource,
          errorMessage: friendly,
        },
        knownSecrets
      );
      if (res.headersSent) res.destroy();
      else writeJsonError(res, 502, friendly);
    }
  }

  private async handleNativeImageRequest(ctx: {
    res: http.ServerResponse;
    pathname: string;
    modelId: string;
    isStream: boolean;
    isPredict: boolean;
    parsedBody: Record<string, unknown>;
  }): Promise<void> {
    const data = this.store.getData();
    const knownSecrets = this.store.getKnownSecrets();
    const abortController = new AbortController();
    ctx.res.once('close', () => {
      if (!ctx.res.writableEnded) abortController.abort();
    });

    try {
      const { target, relay, model } = resolveEffectiveTarget('native', data.imageGen, data.relays);
      const extracted = extractNativeImageRequestParams(ctx.pathname, ctx.parsedBody);
      const result = await executeImageGeneration({
        relay,
        model,
        apiMode: target.apiMode,
        prompt: extracted.prompt,
        size: extracted.size,
        aspectRatio: extracted.aspectRatio,
        count: extracted.count,
        inputImage: extracted.inputImage,
        saveToDisk: Boolean(data.imageGen.saveNativeToDisk),
        config: data.imageGen,
        logStore: this.logStore,
        knownSecrets,
        requestModelLabel: ctx.modelId,
        signal: abortController.signal,
        allowLoopbackForTest: this.allowLoopbackImageDownloadForTest,
      });

      if (ctx.res.writableEnded || ctx.res.destroyed) return;
      const responseObj = buildNativeGeminiImageResponse(result, ctx.isPredict);
      if (ctx.isStream) {
        ctx.res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'close',
        });
        ctx.res.write(`data: ${JSON.stringify(responseObj)}\n\n`);
        ctx.res.end();
        return;
      }

      const outBuf = Buffer.from(JSON.stringify(responseObj), 'utf-8');
      ctx.res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(outBuf.length),
        Connection: 'close',
      });
      ctx.res.end(outBuf);
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode || 502;
      writeJsonError(ctx.res, code, friendlyErrorMessage(err, knownSecrets));
    }
  }
}
