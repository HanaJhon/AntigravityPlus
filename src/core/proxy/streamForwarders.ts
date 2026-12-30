import type http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import type { LogStore } from '../logStore';
import type { Relay, RequestSource } from '../../shared/types';
import { buildUpstreamUrl, friendlyErrorMessage, redactSecrets } from '../../shared/redact';
import { normalizeGeminiTools } from './schemaFix';
import { readStreamToBuffer, requestUpstreamWithSingleRetry } from './upstreamHttp';
import { writeJsonError } from './proxyHttp';
import { applyGeminiThinkingConfig } from './thinkingInjector';
import type { ThinkingLevel } from '../../shared/thinkingCatalog';
import {
  GeminiRequest,
  OpenAIStreamToGeminiConverter,
  UsageTokens,
  geminiToOpenAIRequest,
  openAIResponseToGemini,
} from './openaiAdapter';
import {
  ClaudeStreamToGeminiConverter,
  claudeResponseToGemini,
  geminiToClaudeRequest,
} from './claudeAdapter';

const MAX_USAGE_CAPTURE_BYTES = 2 * 1024 * 1024;
const MAX_SSE_BUFFER_BYTES = 1 * 1024 * 1024;
const NO_USAGE: UsageTokens = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

interface ForwardContext {
  relay: Relay;
  modelId: string;
  upstreamModelId: string;
  requestSource: RequestSource;
  isStream: boolean;
  altSse: boolean;
  rawBody: Buffer;
  res: http.ServerResponse;
  startMs: number;
  knownSecrets: string[];
  signal: AbortSignal;
  thinkingLevel?: ThinkingLevel;
}
function canWrite({ res, signal }: ForwardContext): boolean {
  return !signal.aborted && !res.writableEnded && !res.destroyed;
}

async function withUpstreamBody(
  ctx: ForwardContext,
  upstreamRes: http.IncomingMessage,
  consume: () => Promise<void>
): Promise<void> {
  const abort = () => upstreamRes.destroy();
  if (!canWrite(ctx)) {
    abort();
    return;
  }
  ctx.signal.addEventListener('abort', abort, { once: true });
  try {
    await consume();
  } finally {
    ctx.signal.removeEventListener('abort', abort);
  }
}

function sseLines(processLine: (line: string) => void) {
  let remainder = '';
  return (text: string, ended = false) => {
    if (remainder.length + text.length > MAX_SSE_BUFFER_BYTES) throw new Error('SSE 单行超过 1MiB 上限');
    const lines = (remainder + text).split('\n');
    remainder = ended ? '' : (lines.pop() || '');
    for (const line of lines) processLine(line.trim());
  };
}

function extractUsageFromGeminiObject(obj: unknown): UsageTokens | null {
  if (!obj || typeof obj !== 'object') return null;
  const u = (obj as Record<string, unknown>).usageMetadata;
  if (!u || typeof u !== 'object') return null;
  const rec = u as Record<string, unknown>;
  const inputTokens = Number(rec.promptTokenCount || 0);
  const outputTokens = Number(rec.candidatesTokenCount || 0);
  const totalTokens = Number(rec.totalTokenCount || inputTokens + outputTokens);
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return null;
  return { inputTokens, outputTokens, totalTokens };
}

function logForward(
  logStore: LogStore,
  ctx: ForwardContext,
  statusCode: number,
  retried: boolean,
  usage = NO_USAGE,
  errorMessage?: string
): void {
  logStore.append(
    {
      modelId: ctx.modelId,
      upstreamModelId: ctx.upstreamModelId,
      relayId: ctx.relay.id,
      relayName: ctx.relay.name,
      protocol: ctx.relay.protocol,
      stream: ctx.isStream,
      statusCode,
      ok: statusCode >= 200 && statusCode < 300,
      retried,
      durationMs: Date.now() - ctx.startMs,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      requestSource: ctx.requestSource,
      ...(ctx.thinkingLevel ? { thinkingLevel: ctx.thinkingLevel } : {}),
      ...(errorMessage !== undefined && { errorMessage }),
    },
    ctx.knownSecrets
  );
}

export async function forwardGemini(ctx: ForwardContext, logStore: LogStore): Promise<void> {
  let bodyToSend = ctx.rawBody;
  if (ctx.rawBody.length > 0) {
    try {
      const parsed = JSON.parse(ctx.rawBody.toString('utf-8'));
      const normalized = normalizeGeminiTools(parsed);
      const injected = applyGeminiThinkingConfig(parsed, ctx.upstreamModelId, ctx.thinkingLevel);
      if (normalized || ctx.thinkingLevel) bodyToSend = Buffer.from(JSON.stringify(injected), 'utf-8');
    } catch {
      // 非 JSON 原样透传
    }
  }

  const suffix = ctx.isStream
    ? `:streamGenerateContent${ctx.altSse ? '?alt=sse' : ''}`
    : ':generateContent';
  const upstreamUrl = buildUpstreamUrl(
    ctx.relay.baseUrl,
    'gemini',
    `/v1beta/models/${encodeURIComponent(ctx.upstreamModelId)}${suffix}`
  );
  const { res: upstreamRes, retried } = await requestUpstreamWithSingleRetry({
    url: upstreamUrl,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ctx.relay.apiKey}`,
      'x-goog-api-key': ctx.relay.apiKey,
    },
    body: bodyToSend,
    signal: ctx.signal,
  });

  await withUpstreamBody(ctx, upstreamRes, async () => {
    const statusCode = upstreamRes.statusCode || 502;
    const outHeaders: Record<string, string | string[]> = { Connection: 'close' };
    for (const [k, v] of Object.entries(upstreamRes.headers)) {
      if (v && !['transfer-encoding', 'connection', 'content-length', 'content-encoding', 'keep-alive'].includes(k)) {
        outHeaders[k] = v;
      }
    }
    ctx.res.writeHead(statusCode, outHeaders);

    let usage = NO_USAGE;
    let errorSnippet = '';
    let capture = '';
    let capturedBytes = 0;
    const decoder = new StringDecoder('utf8');
    const parseUsage = (json: string) => {
      try {
        const u = extractUsageFromGeminiObject(JSON.parse(json));
        if (u) usage = u;
      } catch {
        // ignore partial/non-json payloads
      }
    };
    const acceptLines = sseLines((line) => {
      if (line.startsWith('data:')) parseUsage(line.slice(5));
    });

    for await (const chunk of upstreamRes as AsyncIterable<Buffer>) {
      if (!canWrite(ctx)) return;
      ctx.res.write(chunk); // Preserve raw upstream bytes.
      if (statusCode >= 400) {
        if (errorSnippet.length < 400) errorSnippet += decoder.write(chunk).slice(0, 400 - errorSnippet.length);
      } else if (ctx.isStream) {
        acceptLines(decoder.write(chunk));
      } else if (capturedBytes <= MAX_USAGE_CAPTURE_BYTES) {
        capturedBytes += chunk.length;
        if (capturedBytes <= MAX_USAGE_CAPTURE_BYTES) capture += decoder.write(chunk);
        else capture = ''; // Stop capturing; the response still passes through untouched.
      }
    }
    if (!canWrite(ctx)) return;
    const tail = decoder.end();
    if (statusCode >= 400) errorSnippet += tail.slice(0, 400 - errorSnippet.length);
    else if (ctx.isStream) acceptLines(tail, true);
    else if (capturedBytes <= MAX_USAGE_CAPTURE_BYTES && capture) parseUsage(capture + tail);
    ctx.res.end();
    logForward(logStore, ctx, statusCode, retried, usage, statusCode >= 400
      ? `${friendlyErrorMessage(statusCode)} ${redactSecrets(errorSnippet, ctx.knownSecrets)}`.trim()
      : undefined);
  });
}

export async function forwardConverted(ctx: ForwardContext, logStore: LogStore): Promise<void> {
  let geminiReq: GeminiRequest;
  try {
    geminiReq = JSON.parse(ctx.rawBody.toString('utf-8')) as GeminiRequest;
  } catch {
    writeJsonError(ctx.res, 400, '请求体不是合法的 JSON');
    return;
  }

  const { protocol, apiKey, baseUrl } = ctx.relay;
  const openAI = protocol === 'openai';
  const body = openAI
    ? geminiToOpenAIRequest(geminiReq, ctx.upstreamModelId, ctx.isStream, ctx.thinkingLevel)
    : geminiToClaudeRequest(geminiReq, ctx.upstreamModelId, ctx.isStream, ctx.thinkingLevel);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (openAI) headers.Authorization = `Bearer ${apiKey}`;
  else {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  }
  const { res: upstreamRes, retried } = await requestUpstreamWithSingleRetry({
    url: buildUpstreamUrl(baseUrl, protocol, openAI ? '/v1/chat/completions' : '/v1/messages'),
    method: 'POST',
    headers,
    body: Buffer.from(JSON.stringify(body), 'utf-8'),
    signal: ctx.signal,
  });

  await withUpstreamBody(ctx, upstreamRes, async () => {
    const statusCode = upstreamRes.statusCode || 502;
    if (statusCode >= 400) {
      const errBuf = await readStreamToBuffer(upstreamRes);
      if (!canWrite(ctx)) return;
      const errText = redactSecrets(errBuf.toString('utf-8').slice(0, 400), ctx.knownSecrets);
      const friendly = `${friendlyErrorMessage(statusCode)} ${errText}`.trim();
      writeJsonError(ctx.res, statusCode, friendly);
      logForward(logStore, ctx, statusCode, retried, NO_USAGE, friendly);
      return;
    }

    if (!ctx.isStream) {
      const buf = await readStreamToBuffer(upstreamRes);
      if (!canWrite(ctx)) return;
      const parsed = JSON.parse(buf.toString('utf-8')) as Record<string, unknown>;
      const { gemini, usage } = openAI ? openAIResponseToGemini(parsed) : claudeResponseToGemini(parsed);
      const outBuf = Buffer.from(JSON.stringify(gemini), 'utf-8');
      ctx.res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(outBuf.length),
        Connection: 'close',
      });
      ctx.res.end(outBuf);
      logForward(logStore, ctx, 200, retried, usage);
      return;
    }

    ctx.res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'close',
    });

    const converter = openAI ? new OpenAIStreamToGeminiConverter() : new ClaudeStreamToGeminiConverter();
    const writeEvents = (events: Array<Record<string, unknown>>) => {
      for (const event of events) {
        if (!canWrite(ctx)) return;
        ctx.res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    };
    let currentEvent = '';
    const acceptLines = sseLines((line) => {
      if (converter instanceof OpenAIStreamToGeminiConverter) {
        if (line.startsWith('data:')) writeEvents(converter.processDataLine(line.slice(5)));
      } else if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        writeEvents(converter.processEvent(currentEvent, line.slice(5)));
      } else if (line === '') {
        currentEvent = '';
      }
    });
    const decoder = new StringDecoder('utf8');
    for await (const chunk of upstreamRes as AsyncIterable<Buffer>) {
      if (!canWrite(ctx)) return;
      acceptLines(decoder.write(chunk));
    }
    if (!canWrite(ctx)) return;
    acceptLines(decoder.end(), true);
    writeEvents(converter.finish());
    ctx.res.end();
    logForward(logStore, ctx, 200, retried, converter.getUsage());
  });
}
