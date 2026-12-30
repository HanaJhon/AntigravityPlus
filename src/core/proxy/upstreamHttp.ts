import http from 'node:http';
import https from 'node:https';

export interface UpstreamRequestOptions {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface UpstreamResponseResult {
  res: http.IncomingMessage;
  retried: boolean;
}

const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ERR_SSL_UNEXPECTED_EOF_WHILE_READING',
  'ERR_SOCKET_CLOSED',
]);

export function isTransientDisconnectError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as NodeJS.ErrnoException;
  if (e.code && TRANSIENT_CODES.has(e.code)) return true;
  const msg = String(e.message || '').toLowerCase();
  return (
    msg.includes('socket hang up') ||
    msg.includes('unexpected eof') ||
    msg.includes('econnreset') ||
    msg.includes('epipe') ||
    msg.includes('etimedout') ||
    msg.includes('connection reset')
  );
}

function sendOnce(options: UpstreamRequestOptions): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(options.url);
    } catch (e) {
      reject(e);
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    let settled = false;

    const headers: Record<string, string> = { ...options.headers };
    if (options.body && options.body.length > 0) {
      headers['Content-Length'] = String(options.body.length);
    }
    headers['Accept-Encoding'] = 'identity';
    headers['Connection'] = 'close';

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method,
        headers,
      },
      (res) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        resolve(res);
      }
    );

    const timeoutMs = options.timeoutMs ?? 600_000;
    req.setTimeout(timeoutMs, () => {
      if (settled) return;
      const err = Object.assign(new Error('Upstream request timeout'), { code: 'ETIMEDOUT' });
      req.destroy(err);
    });

    const onAbort = () => {
      if (!settled) {
        settled = true;
        cleanupAbort();
        const err = Object.assign(new Error('Client aborted request'), { code: 'ABORT_ERR' });
        req.destroy(err);
        reject(err);
      }
    };

    const cleanupAbort = () => {
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    });

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (options.body && options.body.length > 0) {
      req.write(options.body);
    }
    req.end();
  });
}

/**
 * 发起上游 HTTP 请求：
 * - 仅在尚未收到响应头、且发生瞬时网络断连时自动重试 1 次（总计最多 2 次尝试）。
 * - 收到响应头（无论状态码是 200 还是 4xx/5xx）后立即返回，不再重试。
 */
export async function requestUpstreamWithSingleRetry(
  options: UpstreamRequestOptions
): Promise<UpstreamResponseResult> {
  try {
    const res = await sendOnce(options);
    return { res, retried: false };
  } catch (err) {
    if (options.signal?.aborted || !isTransientDisconnectError(err)) {
      throw err;
    }
    // 仅单次断连重试（绝不循环、绝不切换其他站或 Key）
    const res = await sendOnce(options);
    return { res, retried: true };
  }
}

/** 将 IncomingMessage 完整读成 Buffer（用于非流式转换或错误响应读取） */
export async function readStreamToBuffer(stream: http.IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('响应体过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}
