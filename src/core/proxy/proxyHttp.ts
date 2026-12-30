import type http from 'node:http';

const MAX_BODY_BYTES = 32 * 1024 * 1024;

export function writeJsonError(res: http.ServerResponse, statusCode: number, message: string): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(
    JSON.stringify({
      error: {
        code: statusCode,
        message,
        status: statusCode === 401 ? 'UNAUTHENTICATED' : 'ERROR',
      },
    }),
    'utf-8'
  );
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.length),
    Connection: 'close',
  });
  res.end(payload);
}

export function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const len = Number(contentLengthHeader);
      if (!Number.isFinite(len) || len < 0) {
        reject(Object.assign(new Error('无效的 Content-Length'), { statusCode: 400 }));
        return;
      }
      if (len > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体超过 32MB 上限'), { statusCode: 413 }));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error('请求体超过 32MB 上限'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
