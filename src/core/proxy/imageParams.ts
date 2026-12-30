import type { ImageApiMode, ImageExtraParam, ImageGenConfig, Relay } from '../../shared/types';
import { friendlyErrorMessage, redactSecrets } from '../../shared/redact';

export function resolveImageApiMode(
  apiMode: ImageApiMode,
  relayProtocol: Relay['protocol']
): Exclude<ImageApiMode, 'auto'> {
  if (apiMode && apiMode !== 'auto') return apiMode;
  return relayProtocol === 'gemini' ? 'gemini-native' : 'openai-images';
}

export function parseExtraParams(params: ImageExtraParam[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const item of params || []) {
    const key = (item.key || '').trim();
    if (!key) continue;
    const rawVal = item.value ?? '';
    switch (item.type) {
      case 'string':
        result[key] = rawVal;
        break;
      case 'number': {
        const trimmed = rawVal.trim();
        if (!trimmed) {
          throw new Error(`自定义参数「${key}」类型为数字，但参数值为空`);
        }
        const num = Number(trimmed);
        if (!Number.isFinite(num)) {
          throw new Error(`自定义参数「${key}」不是有效数字：${rawVal}`);
        }
        result[key] = num;
        break;
      }
      case 'boolean': {
        const lower = rawVal.trim().toLowerCase();
        if (lower === 'true') {
          result[key] = true;
        } else if (lower === 'false') {
          result[key] = false;
        } else {
          throw new Error(`自定义参数「${key}」类型为布尔，请填写 true 或 false`);
        }
        break;
      }
      case 'json': {
        try {
          result[key] = JSON.parse(rawVal);
        } catch (err) {
          throw new Error(
            `自定义参数「${key}」不是合法 JSON：${err instanceof Error ? err.message : String(err)}`
          );
        }
        break;
      }
      default:
        result[key] = rawVal;
    }
  }
  return result;
}

function normalizeOptionalToken(val?: string): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return undefined;
  return trimmed;
}

/**
 * 参数合并规则：
 * - 单次请求显式传入的非 auto 尺寸/比例优先
 * - 仅在请求未指定或传 auto 时应用全局默认尺寸/比例
 * - 自定义扩展参数严格按声明类型解析后合入
 */
export function resolveEffectiveImageParams(
  reqParams: { size?: string; aspectRatio?: string },
  config: ImageGenConfig
): { size?: string; aspectRatio?: string; extra: Record<string, unknown> } {
  const reqSize = normalizeOptionalToken(reqParams.size);
  const defSize = normalizeOptionalToken(config.defaultSize);
  const size = reqSize ?? defSize;

  const reqRatio = normalizeOptionalToken(reqParams.aspectRatio);
  const defRatio = normalizeOptionalToken(config.defaultAspectRatio);
  const aspectRatio = reqRatio ?? defRatio;

  const extra = parseExtraParams(config.extraParams || []);
  return { size, aspectRatio, extra };
}

type ImageSizeTier = '1K' | '2K' | '4K' | '8K';

const NANO_BANANA_3_PIXEL_TABLE: Record<string, Record<ImageSizeTier, string>> = {
  '1:1': { '1K': '1024x1024', '2K': '2048x2048', '4K': '4096x4096', '8K': '8192x8192' },
  '1:4': { '1K': '512x2048', '2K': '1024x4096', '4K': '2048x8192', '8K': '4096x16384' },
  '1:8': { '1K': '352x2816', '2K': '704x5632', '4K': '1408x11264', '8K': '2816x22528' },
  '2:3': { '1K': '832x1248', '2K': '1664x2496', '4K': '3328x4992', '8K': '6656x9984' },
  '3:2': { '1K': '1248x832', '2K': '2496x1664', '4K': '4992x3328', '8K': '9984x6656' },
  '3:4': { '1K': '864x1152', '2K': '1752x2336', '4K': '3504x4672', '8K': '7008x9344' },
  '4:1': { '1K': '2048x512', '2K': '4096x1024', '4K': '8192x2048', '8K': '16384x4096' },
  '4:3': { '1K': '1152x864', '2K': '2336x1752', '4K': '4672x3504', '8K': '9344x7008' },
  '4:5': { '1K': '895x1120', '2K': '1817x2272', '4K': '3634x4544', '8K': '7268x9088' },
  '5:4': { '1K': '1120x895', '2K': '2272x1817', '4K': '4544x3634', '8K': '9088x7268' },
  '8:1': { '1K': '2816x352', '2K': '5632x704', '4K': '11264x1408', '8K': '22528x2816' },
  '9:16': { '1K': '756x1344', '2K': '1530x2720', '4K': '3060x5440', '8K': '6120x10880' },
  '16:9': { '1K': '1344x756', '2K': '2720x1530', '4K': '5440x3060', '8K': '10880x6120' },
  '21:9': { '1K': '1493x640', '2K': '3061x1312', '4K': '6122x2624', '8K': '12244x5248' },
};

/** 将 1K/2K/4K/8K 分辨率档位按 Nano Banana 3 官方「档位 × 比例」像素表换算为 WIDTHxHEIGHT */
export function resolveTierToPixelSize(tier: string, aspectRatio?: string): string | undefined {
  const normalizedTier = (tier || '').trim().toUpperCase();
  if (
    normalizedTier !== '1K' &&
    normalizedTier !== '2K' &&
    normalizedTier !== '4K' &&
    normalizedTier !== '8K'
  ) {
    return undefined;
  }
  const ratioKey = (aspectRatio || '').trim();
  const row = NANO_BANANA_3_PIXEL_TABLE[ratioKey] || NANO_BANANA_3_PIXEL_TABLE['1:1'];
  return row[normalizedTier];
}

export function isImageSizeRejection(statusCode: number, bodyText: string): boolean {
  // 部分 OpenAI 中转站会把 invalid_image_size 包装在 HTTP 429 中返回
  if (statusCode !== 400 && statusCode !== 422 && statusCode !== 429) return false;
  const text = bodyText || '';
  return /invalid_image_size|WIDTHxHEIGHT|invalid[_\s]+(?:image[_\s]+)?size|unsupported.*size|size.*(?:must be|必须是|不支持|invalid)/i.test(
    text
  );
}

export function formatUpstreamImageError(statusCode: number, bodyText: string, knownSecrets: string[]): string {
  const safeErr = redactSecrets(bodyText.slice(0, 400), knownSecrets);
  if (isImageSizeRejection(statusCode, bodyText)) {
    return `生图尺寸参数不被该中转站支持（HTTP ${statusCode}）。${safeErr}`.trim();
  }
  return `${friendlyErrorMessage(statusCode)} ${safeErr}`.trim();
}

export function isAspectRatioRejection(statusCode: number, responseText: string): boolean {
  if (statusCode !== 400 && statusCode !== 422) return false;
  const text = responseText || '';
  return /aspect[_-]?ratio|aspectRatio|unknown\s+param|unsupported\s+param|unrecognized\s+request\s+argument|extra\s+inputs\s+are\s+not\s+permitted|unknown\s+field/i.test(
    text
  );
}
