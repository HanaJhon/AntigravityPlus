import { RelayProtocol } from './types';

/** 将单个 API Key 脱敏为如 sk-***abcd 或 **** */
export function maskApiKey(key: string | undefined | null): string {
  if (!key) return '';
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '****';
  const prefix = trimmed.startsWith('sk-ant-')
    ? 'sk-ant-'
    : trimmed.startsWith('sk-')
      ? 'sk-'
      : trimmed.slice(0, 3);
  const tail = trimmed.slice(-4);
  return `${prefix}***${tail}`;
}

/**
 * 清洗任意字符串中可能包含的明文密钥（包括显式传入的 knownSecrets 以及常见 sk-/AIza/Bearer 模式），
 * 确保日志、错误提示与诊断输出绝不泄露完整 API Key。
 */
export function redactSecrets(input: string, knownSecrets: string[] = []): string {
  let out = input || '';
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join(maskApiKey(secret));
    }
  }
  // 匹配常见 API Key 模式（sk-..., AIza..., Bearer ...）
  out = out.replace(/\b(sk-(?:ant-)?[A-Za-z0-9_-]{8,})\b/g, (m) => maskApiKey(m));
  out = out.replace(/\b(AIza[0-9A-Za-z_-]{16,})\b/g, (m) => maskApiKey(m));
  out = out.replace(/([?&](?:key|api_key|apikey|access_token|token|secret)=)([^&\s'"`]+)/gi, (_, p1) => `${p1}***`);
  out = out.replace(/(authorization\s*[:=]\s*)(bearer|basic|token|apikey|api-key)?\s*([^\s"',;]+)/gi, (_, p1, scheme, token) => `${p1}${scheme ? `${scheme} ` : ''}${maskApiKey(token)}`);
  out = out.replace(/((?:x-goog-api-key|x-api-key|api[-_]?key)["'\s:=]+)([^\s"',;]+)/gi, (_, p1) => `${p1}***`);
  return out;
}

/** 规范化用户输入的根地址，去掉尾随斜杠及多余空格 */
export function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

/** 根据协议安全拼接上游路径，自动避免 /v1/v1 或 /v1beta/v1beta 重复 */
export function buildUpstreamUrl(baseUrl: string, protocol: RelayProtocol, endpointPath: string): string {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;

  if (protocol === 'gemini') {
    const baseWithoutV1Beta = cleanBase.replace(/\/v1beta$/i, '');
    return `${baseWithoutV1Beta}${cleanPath}`;
  }
  // openai / claude 均使用 /v1/...
  const baseWithoutV1 = cleanBase.replace(/\/v1$/i, '');
  return `${baseWithoutV1}${cleanPath}`;
}

/** 判断 URL 是否指向本机环回地址（用于防止代理连自己造成死循环） */
export function isLoopbackUrl(rawUrl: string): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '0.0.0.0' ||
      host.startsWith('127.')
    );
  } catch {
    return false;
  }
}

/** 将常见网络错误或 HTTP 状态码转为普通用户一眼能看懂的中文大白话 */
export function friendlyErrorMessage(errOrStatus: unknown, secrets: string[] = []): string {
  if (typeof errOrStatus === 'number') {
    switch (errOrStatus) {
      case 400:
        return '中转站拒绝了请求参数（HTTP 400），可能是该模型不支持当前参数或工具格式';
      case 401:
        return 'API Key 无效、已过期或未授权（HTTP 401），请检查中转站密钥';
      case 403:
        return '没有权限访问该中转站或模型（HTTP 403），请检查账号分组与权限';
      case 404:
        return '找不到该接口或模型（HTTP 404），请检查中转站地址、协议类型或模型名称';
      case 429:
        return '请求过于频繁或余额/额度不足（HTTP 429），请稍后再试或检查中转站余额';
      case 500:
      case 502:
      case 503:
      case 504:
        return `中转站服务端暂时异常（HTTP ${errOrStatus}），请稍后重试或切换其他中转站`;
      default:
        return `中转站返回异常状态码（HTTP ${errOrStatus}）`;
    }
  }

  const raw =
    errOrStatus instanceof Error
      ? `${(errOrStatus as NodeJS.ErrnoException).code ? `[${(errOrStatus as NodeJS.ErrnoException).code}] ` : ''}${errOrStatus.message}`
      : String(errOrStatus ?? '未知错误');
  const safe = redactSecrets(raw, secrets);

  if (/EADDRINUSE/i.test(safe)) {
    return '本地代理端口已被其他程序占用，请在「设置」中更换一个新端口（例如 17779）';
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(safe)) {
    return '无法解析中转站域名，请检查网址是否拼写错误或本机网络是否正常';
  }
  if (/ECONNREFUSED/i.test(safe)) {
    return '连接被目标地址拒绝，请确认中转站网址和端口是否正确';
  }
  if (/ETIMEDOUT|timeout|AbortError/i.test(safe)) {
    return '连接中转站超时，可能是网络较慢或中转站无响应';
  }
  if (/ECONNRESET|socket hang up|EPIPE|ERR_SSL_UNEXPECTED_EOF|unexpected eof/i.test(safe)) {
    return '与中转站的网络连接意外断开（已自动重试 1 次仍失败），请稍后再试';
  }
  if (/CERT_|SSL|TLS|self signed/i.test(safe)) {
    return 'HTTPS 证书校验失败，请检查中转站网址是否为正规 HTTPS 站点';
  }
  if (/Invalid URL/i.test(safe)) {
    return '中转站网址格式不正确，请以 https:// 或 http:// 开头';
  }
  return safe.slice(0, 260);
}
