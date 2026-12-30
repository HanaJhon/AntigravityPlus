import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import type { GeneratedImageItem } from '../../shared/types';

export const IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;
export const IMAGE_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024; // 25MB
const MAX_REDIRECTS = 5;
const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024; // 20MB

export interface InputImageData {
  buffer: Buffer;
  base64Data: string;
  mimeType: string;
  filename: string;
}

export function detectMimeTypeFromBuffer(buf: Buffer, fallbackHeader?: string): string {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.replace(/^\\[|\\]$/g, '').toLowerCase();
  const kind = net.isIP(clean);
  if (kind === 4) {
    const p = clean.split('.').map(Number);
    const n = (((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3]) >>> 0;
    return p[0] === 0 || p[0] === 10 || p[0] === 127 || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && (p[1] === 168 || p[1] === 0)) || (p[0] === 198 && (p[1] === 18 || p[1] === 19 || p[1] === 51)) ||
      (p[0] === 203 && p[1] === 0 && p[2] === 113) || p[0] >= 224 || n === 0xffffffff;
  }
  if (kind !== 6) return true;
  const normalized = clean.split('%')[0];
  if (normalized === '::' || normalized === '::1') return true;
  const mapped = normalized.match(/^::ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/);
  if (mapped) return isPrivateOrReservedIp(mapped[1]);
  const first = parseInt(normalized.split(':').filter(Boolean)[0] || '0', 16);
  return first === 0 || (first & 0xff00) === 0xff00 || (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 || normalized.startsWith('2001:db8:');
}

export async function resolveAndValidatePublicHost(hostname: string, allowLoopbackForTest = false): Promise<string[]> {
  const host = hostname.replace(/^\\[|\\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) throw new Error('安全拦截：不允许访问本地地址');
  const addresses = net.isIP(host) ? [host] : (await dns.promises.lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
  if (!addresses.length || (!allowLoopbackForTest && addresses.some(isPrivateOrReservedIp))) {
    throw new Error('安全拦截：图片地址解析到非公网 IP');
  }
  return addresses;
}

type LookupOptions = { all?: boolean; family?: number } | number;
type LookupCallback = (err: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

export function createPublicLookup(allowLoopbackForTest = false) {
  return (hostname: string, optionsOrCallback: LookupOptions | LookupCallback, maybeCallback?: LookupCallback): void => {
    const opts = typeof optionsOrCallback === 'function' ? {} : (typeof optionsOrCallback === 'number' ? { family: optionsOrCallback } : optionsOrCallback);
    const callback = (typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback) as LookupCallback;
    dns.promises.lookup(hostname, { all: true, verbatim: true }).then((entries) => {
      const allowed = entries.filter((entry) => (allowLoopbackForTest || !isPrivateOrReservedIp(entry.address)) && (!opts.family || entry.family === opts.family));
      if (!allowed.length || (!allowLoopbackForTest && entries.some((entry) => isPrivateOrReservedIp(entry.address)))) {
        callback(new Error('安全拦截：DNS 解析包含非公网 IP'), '', 0);
        return;
      }
      if (opts.all === true) callback(null, allowed.map((entry) => ({ address: entry.address, family: entry.family })));
      else callback(null, allowed[0].address, allowed[0].family);
    }, (err) => callback(err instanceof Error ? err : new Error(String(err)), '', 0));
  };
}

export function extensionForMimeType(mimeType: string): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('gif')) return '.gif';
  return '.png';
}

export function downloadImageAsBase64(
  imageUrl: string,
  options?: {
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    signal?: AbortSignal;
    allowLoopbackForTest?: boolean;
  }
): Promise<{ base64Data: string; mimeType: string }> {
  const timeoutMs = options?.timeoutMs ?? IMAGE_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? IMAGE_DOWNLOAD_MAX_BYTES;
  const maxRedirects = options?.maxRedirects ?? MAX_REDIRECTS;

  const fetchOne = (currentUrl: string, redirectsLeft: number): Promise<{ base64Data: string; mimeType: string }> => {
    return new Promise((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch {
        reject(new Error(`图片链接格式不正确：${currentUrl}`));
        return;
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        reject(new Error(`安全拦截：不允许下载非 http/https 协议的图片地址（${parsed.protocol}）`));
        return;
      }

      const transport = parsed.protocol === 'https:' ? https : http;
      const allowLoopbackForTest = options?.allowLoopbackForTest === true;
      if (!allowLoopbackForTest && (parsed.hostname === 'localhost' || parsed.hostname.endsWith('.localhost') || isPrivateOrReservedIp(parsed.hostname))) {
        reject(new Error('安全拦截：图片地址指向非公网主机'));
        return;
      }
      let settled = false;
      const finish = (err?: Error, value?: { base64Data: string; mimeType: string }) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        if (err) reject(err);
        else resolve(value!);
      };

      const req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          headers: {
            Accept: 'image/*,*/*;q=0.8',
            'Accept-Encoding': 'identity',
            Connection: 'close',
          },
          lookup: createPublicLookup(allowLoopbackForTest),
          servername: parsed.hostname,
        } as http.RequestOptions,
        (res) => {
          const status = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) {
              finish(new Error('图片下载重定向次数过多，已中止'));
              return;
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(res.headers.location, currentUrl).toString();
            } catch {
              finish(new Error('图片下载重定向地址无效'));
              return;
            }
            fetchOne(nextUrl, redirectsLeft - 1).then(
              (val) => finish(undefined, val),
              (err) => finish(err instanceof Error ? err : new Error(String(err)))
            );
            return;
          }

          if (status < 200 || status >= 300) {
            res.resume();
            finish(new Error(`下载图片失败（HTTP ${status}）`));
            return;
          }

          const contentLength = Number(res.headers['content-length'] || 0);
          if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            res.destroy();
            finish(new Error(`图片体积超过上限（最大允许 ${Math.round(maxBytes / (1024 * 1024))}MB）`));
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              res.destroy();
              finish(new Error(`图片体积超过上限（最大允许 ${Math.round(maxBytes / (1024 * 1024))}MB）`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            if (buf.length === 0) {
              finish(new Error('下载到的图片内容为空'));
              return;
            }
            const headerCt = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : undefined;
            const mimeType = detectMimeTypeFromBuffer(buf, headerCt);
            if (!mimeType) {
              finish(new Error('下载内容不是受支持的 PNG/JPEG/WebP/GIF 图片'));
              return;
            }
            finish(undefined, { base64Data: buf.toString('base64'), mimeType });
          });
          res.on('error', (err) => finish(err));
        }
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`下载图片超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
      });

      const onAbort = () => {
        req.destroy(new Error('图片下载已取消'));
      };
      const cleanupAbort = () => {
        options?.signal?.removeEventListener('abort', onAbort);
      };
      if (options?.signal) {
        if (options.signal.aborted) {
          onAbort();
          finish(new Error('图片下载已取消'));
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('error', (err) => finish(err));
      req.end();
    });
  };

  return fetchOne(imageUrl, maxRedirects);
}

export function saveImageToDisk(
  base64Data: string,
  mimeType: string,
  options: { saveDir: string; outputPath?: string; index?: number }
): string {
  if (!detectMimeTypeFromBuffer(Buffer.from(base64Data, 'base64'))) {
    throw new Error('写入内容不是受支持的 PNG/JPEG/WebP/GIF 图片');
  }
  const ext = extensionForMimeType(mimeType);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  const rand = crypto.randomBytes(3).toString('hex');
  const defaultName = `img-${stamp}-${rand}${options.index && options.index > 0 ? `-${options.index + 1}` : ''}${ext}`;

  let targetPath: string;
  if (options.outputPath && options.outputPath.trim()) {
    const rawOut = options.outputPath.trim();
    const resolved = path.isAbsolute(rawOut) ? rawOut : path.join(options.saveDir, rawOut);
    const hasExt = Boolean(path.extname(resolved));
    if (!hasExt || (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory())) {
      targetPath = path.join(resolved, defaultName);
    } else if (options.index && options.index > 0) {
      const parsed = path.parse(resolved);
      targetPath = path.join(parsed.dir, `${parsed.name}-${options.index + 1}${parsed.ext}`);
    } else {
      targetPath = resolved;
    }
  } else {
    targetPath = path.join(options.saveDir, defaultName);
  }

  fs.mkdirSync(options.saveDir, { recursive: true });
  const saveRootRaw = fs.realpathSync(options.saveDir);
  const saveRoot = process.platform === 'win32' ? saveRootRaw.toLowerCase() : saveRootRaw;
  const isWithin = (candidate: string) => {
    const normalized = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    return normalized === saveRoot || normalized.startsWith(`${saveRoot}${path.sep}`);
  };
  if (!isWithin(path.resolve(targetPath))) throw new Error('安全拦截：输出路径必须位于图片保存目录内');
  const targetParent = path.dirname(path.resolve(targetPath));
  fs.mkdirSync(targetParent, { recursive: true });
  if (!isWithin(fs.realpathSync(targetParent))) throw new Error('安全拦截：输出目录符号链接越界');
  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) throw new Error('安全拦截：拒绝覆盖符号链接');
  const outputExt = path.extname(targetPath).toLowerCase();
  if (outputExt && !['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(outputExt)) throw new Error('安全拦截：仅允许图片文件扩展名');
  fs.writeFileSync(targetPath, Buffer.from(base64Data, 'base64'), { flag: 'wx' });
  return path.resolve(targetPath);
}

export function readInputImageFile(filePath: string, allowedRootDir?: string): InputImageData {
  const trimmed = (filePath || '').trim();
  if (!trimmed) {
    throw new Error('参考图路径不能为空');
  }
  if (!fs.existsSync(trimmed)) {
    throw new Error(`找不到参考图文件：${trimmed}`);
  }
  const stat = fs.statSync(trimmed);
  if (allowedRootDir) {
    const resolveExistingRoot = (candidate: string): { root: string; suffix: string } => {
      const absolute = path.resolve(candidate);
      let current = absolute;
      const suffix: string[] = [];
      while (!fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) throw new Error('安全拦截：图片保存目录无有效祖先');
        suffix.unshift(path.basename(current));
        current = parent;
      }
      return { root: fs.realpathSync(current), suffix: suffix.join(path.sep) };
    };
    const rootInfo = resolveExistingRoot(allowedRootDir);
    const root = process.platform === 'win32' ? rootInfo.root.toLowerCase() : rootInfo.root;
    const realRaw = fs.realpathSync(trimmed);
    const real = process.platform === 'win32' ? realRaw.toLowerCase() : realRaw;
    const boundary = rootInfo.suffix ? path.join(root, rootInfo.suffix) : root;
    const normalizedBoundary = process.platform === 'win32' ? boundary.toLowerCase() : boundary;
    if (!(real === normalizedBoundary || real.startsWith(`${normalizedBoundary}${path.sep}`))) throw new Error('安全拦截：参考图路径必须位于图片保存目录内');
    if (fs.lstatSync(trimmed).isSymbolicLink()) throw new Error('安全拦截：拒绝通过符号链接读取参考图');
  }
  if (!stat.isFile()) {
    throw new Error(`参考图路径不是有效文件：${trimmed}`);
  }
  if (stat.size === 0) {
    throw new Error(`参考图文件为空：${trimmed}`);
  }
  if (stat.size > MAX_INPUT_IMAGE_BYTES) {
    throw new Error(`参考图文件超过 20MB 上限，请压缩后再试`);
  }
  const buffer = fs.readFileSync(trimmed);
  const mimeType = detectMimeTypeFromBuffer(buffer);
  if (!mimeType) throw new Error('参考图内容不是受支持的 PNG/JPEG/WebP/GIF 图片');
  return {
    buffer,
    base64Data: buffer.toString('base64'),
    mimeType,
    filename: path.basename(trimmed) || `input${extensionForMimeType(mimeType)}`,
  };
}

export function buildMultipartFormData(
  fields: Record<string, unknown>,
  fileField: { name: string; filename: string; contentType: string; data: Buffer }
): { body: Buffer; contentType: string } {
  const boundary = `----AntigravityPlusBoundary${crypto.randomBytes(12).toString('hex')}`;
  const chunks: Buffer[] = [];

  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    const strVal = typeof v === 'string' ? v : JSON.stringify(v);
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${strVal}\r\n`,
        'utf-8'
      )
    );
  }

  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\nContent-Type: ${fileField.contentType}\r\n\r\n`,
      'utf-8'
    )
  );
  chunks.push(fileField.data);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8'));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export function extractImagesFromText(text: string): GeneratedImageItem[] {
  const items: GeneratedImageItem[] = [];
  const seen = new Set<string>();

  // 1. data:image/...;base64,...
  const dataUriRe = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)/g;
  let m: RegExpExecArray | null;
  while ((m = dataUriRe.exec(text)) !== null) {
    const mimeType = m[1].toLowerCase();
    const base64Data = m[2].replace(/\s+/g, '');
    const key = `b64:${base64Data.slice(0, 64)}`;
    if (!seen.has(key)) {
      seen.add(key);
      items.push({ mimeType, base64Data });
    }
  }

  // 2. Markdown 图片 ![alt](url)
  const mdRe = /!\[[^\]]*\]\(([^)\s]+)\)/g;
  while ((m = mdRe.exec(text)) !== null) {
    const url = m[1].trim();
    if (url.startsWith('data:image/')) continue;
    if (!seen.has(`url:${url}`)) {
      seen.add(`url:${url}`);
      items.push({ mimeType: 'image/png', url });
    }
  }

  // 3. 兜底提取独立 http(s) 图片 URL
  if (items.length === 0) {
    const urlRe = /(https?:\/\/[^\s"'<>)\]]+)/g;
    while ((m = urlRe.exec(text)) !== null) {
      const url = m[1].replace(/[.,;]+$/, '');
      if (!seen.has(`url:${url}`)) {
        seen.add(`url:${url}`);
        items.push({ mimeType: 'image/png', url });
      }
    }
  }

  return items;
}

export function stripEmbeddedImageDataFromText(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\(\s*data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n\s]+\s*\)/g, '')
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]+/g, '')
    .trim();
}
