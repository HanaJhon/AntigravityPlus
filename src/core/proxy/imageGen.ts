import {
  GeneratedImageItem,
  ImageApiMode,
  ImageGenConfig,
  ImageTargetConfig,
  ImageTestResult,
  Relay,
} from '../../shared/types';
import { LogStore } from '../logStore';
import { buildUpstreamUrl, friendlyErrorMessage } from '../../shared/redact';
import { readStreamToBuffer, requestUpstreamWithSingleRetry } from './upstreamHttp';
import {
  formatUpstreamImageError,
  isAspectRatioRejection,
  isImageSizeRejection,
  resolveEffectiveImageParams,
  resolveImageApiMode,
  resolveTierToPixelSize,
} from './imageParams';
import {
  buildMultipartFormData,
  detectMimeTypeFromBuffer,
  downloadImageAsBase64,
  extensionForMimeType,
  extractImagesFromText,
  saveImageToDisk,
  stripEmbeddedImageDataFromText,
  type InputImageData,
} from './imageMedia';

export {
  isAspectRatioRejection,
  isImageSizeRejection,
  parseExtraParams,
  resolveEffectiveImageParams,
  resolveImageApiMode,
  resolveTierToPixelSize,
} from './imageParams';
export {
  IMAGE_DOWNLOAD_MAX_BYTES,
  IMAGE_DOWNLOAD_TIMEOUT_MS,
  detectMimeTypeFromBuffer,
  downloadImageAsBase64,
  readInputImageFile,
  saveImageToDisk,
  type InputImageData,
} from './imageMedia';

const IMAGE_MODEL_NAME_RE =
  /image|imagen|banana|dall-e|gpt-image|flux|midjourney|seedream|kolors|ideogram|recraft/i;

export interface ExecuteImageGenOptions {
  relay: Relay;
  model: string;
  apiMode: ImageApiMode;
  prompt: string;
  size?: string;
  aspectRatio?: string;
  count?: number;
  inputImage?: InputImageData;
  saveToDisk?: boolean;
  outputPath?: string;
  config: ImageGenConfig;
  logStore?: LogStore;
  knownSecrets?: string[];
  requestModelLabel?: string;
  signal?: AbortSignal;
  allowLoopbackForTest?: boolean;
}
/**
 * 判断 Antigravity 发给本地代理的请求是否属于原生生图请求：
 * - 路由为 :predict
 * - generationConfig.responseModalities 包含 IMAGE
 * - generationConfig.imageConfig 存在
 * - 模型名命中生图特征（image/imagen/banana 等）
 */
export function detectNativeImageRequest(
  pathname: string,
  modelId: string,
  parsedBody: Record<string, unknown> | null
): boolean {
  if (pathname.endsWith(':predict')) return true;
  if (IMAGE_MODEL_NAME_RE.test(modelId)) return true;

  const genCfg =
    parsedBody?.generationConfig && typeof parsedBody.generationConfig === 'object'
      ? (parsedBody.generationConfig as Record<string, unknown>)
      : null;

  if (genCfg) {
    if (Array.isArray(genCfg.responseModalities)) {
      if (genCfg.responseModalities.some((m) => String(m).toUpperCase() === 'IMAGE')) {
        return true;
      }
    }
    if (genCfg.imageConfig && typeof genCfg.imageConfig === 'object' && !Array.isArray(genCfg.imageConfig)) {
      return true;
    }
  }
  return false;
}

export function extractNativeImageRequestParams(
  pathname: string,
  parsedBody: Record<string, unknown>
): {
  prompt: string;
  size?: string;
  aspectRatio?: string;
  count?: number;
  inputImage?: InputImageData;
} {
  if (pathname.endsWith(':predict')) {
    const instances = Array.isArray(parsedBody.instances) ? parsedBody.instances : [];
    const first =
      instances[0] && typeof instances[0] === 'object' ? (instances[0] as Record<string, unknown>) : {};
    const prompt = typeof first.prompt === 'string' ? first.prompt.trim() : '';
    const params =
      parsedBody.parameters && typeof parsedBody.parameters === 'object'
        ? (parsedBody.parameters as Record<string, unknown>)
        : {};
    const aspectRatio = typeof params.aspectRatio === 'string' ? params.aspectRatio : undefined;
    const size =
      typeof params.imageSize === 'string'
        ? params.imageSize
        : typeof params.size === 'string'
          ? params.size
          : undefined;
    const sampleCount = Number(params.sampleCount);
    const count = Number.isInteger(sampleCount) && sampleCount >= 1 && sampleCount <= 4 ? sampleCount : undefined;
    return { prompt: prompt || 'Generate an image', size, aspectRatio, count };
  }

  const promptParts: string[] = [];
  let inputImage: InputImageData | undefined;
  const contents = Array.isArray(parsedBody.contents) ? parsedBody.contents : [];
  for (const c of contents) {
    if (!c || typeof c !== 'object') continue;
    const rec = c as Record<string, unknown>;
    const parts = Array.isArray(rec.parts) ? rec.parts : [];
    for (const p of parts) {
      if (!p || typeof p !== 'object') continue;
      const pr = p as Record<string, unknown>;
      if (typeof pr.text === 'string' && pr.text.trim()) {
        promptParts.push(pr.text.trim());
      }
      const inline = (pr.inlineData || pr.inline_data) as Record<string, unknown> | undefined;
      if (!inputImage && inline && typeof inline.data === 'string' && inline.data.length > 0) {
        const buf = Buffer.from(inline.data, 'base64');
        const mimeType =
          typeof inline.mimeType === 'string'
            ? inline.mimeType
            : typeof inline.mime_type === 'string'
              ? inline.mime_type
              : detectMimeTypeFromBuffer(buf);
        inputImage = {
          buffer: buf,
          base64Data: inline.data,
          mimeType,
          filename: `reference${extensionForMimeType(mimeType)}`,
        };
      }
    }
  }

  const genCfg =
    parsedBody.generationConfig && typeof parsedBody.generationConfig === 'object'
      ? (parsedBody.generationConfig as Record<string, unknown>)
      : {};
  const imgCfg =
    genCfg.imageConfig && typeof genCfg.imageConfig === 'object'
      ? (genCfg.imageConfig as Record<string, unknown>)
      : {};

  const aspectRatio =
    typeof imgCfg.aspectRatio === 'string'
      ? imgCfg.aspectRatio
      : typeof imgCfg.aspect_ratio === 'string'
        ? imgCfg.aspect_ratio
        : undefined;
  const size =
    typeof imgCfg.imageSize === 'string'
      ? imgCfg.imageSize
      : typeof imgCfg.size === 'string'
        ? imgCfg.size
        : undefined;
  const candidateCount = Number(genCfg.candidateCount);
  const count =
    Number.isInteger(candidateCount) && candidateCount >= 1 && candidateCount <= 4 ? candidateCount : undefined;

  return {
    prompt: promptParts.join('\n').trim() || 'Generate an image',
    size,
    aspectRatio,
    count,
    inputImage,
  };
}

interface RawUpstreamImageResult {
  images: GeneratedImageItem[];
  text?: string;
  retried: boolean;
  aspectRatioRetried: boolean;
}

async function callGeminiNativeImage(ctx: {
  relay: Relay;
  model: string;
  prompt: string;
  size?: string;
  aspectRatio?: string;
  inputImage?: InputImageData;
  extra: Record<string, unknown>;
  knownSecrets: string[];
  signal?: AbortSignal;
}): Promise<RawUpstreamImageResult> {
  const url = buildUpstreamUrl(
    ctx.relay.baseUrl,
    'gemini',
    `/v1beta/models/${encodeURIComponent(ctx.model)}:generateContent`
  );

  const buildPayload = (includeAspectRatio: boolean): Record<string, unknown> => {
    const parts: Array<Record<string, unknown>> = [];
    if (ctx.inputImage) {
      parts.push({
        inlineData: {
          mimeType: ctx.inputImage.mimeType,
          data: ctx.inputImage.base64Data,
        },
      });
    }
    parts.push({ text: ctx.prompt });

    const imageConfig: Record<string, unknown> = {};
    if (ctx.size) imageConfig.imageSize = ctx.size;
    if (includeAspectRatio && ctx.aspectRatio) imageConfig.aspectRatio = ctx.aspectRatio;

    const payload: Record<string, unknown> = {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE', 'TEXT'],
      },
    };

    for (const [k, v] of Object.entries(ctx.extra)) {
      if (k === 'imageConfig' && v && typeof v === 'object' && !Array.isArray(v)) {
        Object.assign(imageConfig, v as Record<string, unknown>);
      } else if (k === 'generationConfig' && v && typeof v === 'object' && !Array.isArray(v)) {
        Object.assign(payload.generationConfig as Record<string, unknown>, v as Record<string, unknown>);
      } else {
        payload[k] = v;
      }
    }

    if (Object.keys(imageConfig).length > 0) {
      (payload.generationConfig as Record<string, unknown>).imageConfig = imageConfig;
    }
    return payload;
  };

  const send = async (includeAspectRatio: boolean) => {
    const body = Buffer.from(JSON.stringify(buildPayload(includeAspectRatio)), 'utf-8');
    const { res, retried } = await requestUpstreamWithSingleRetry({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.relay.apiKey}`,
        'x-goog-api-key': ctx.relay.apiKey,
      },
      body,
      signal: ctx.signal,
    });
    const status = res.statusCode || 502;
    const buf = await readStreamToBuffer(res);
    return { status, text: buf.toString('utf-8'), retried };
  };

  let aspectRatioRetried = false;
  let resp = await send(Boolean(ctx.aspectRatio));
  if (ctx.aspectRatio && isAspectRatioRejection(resp.status, resp.text)) {
    aspectRatioRetried = true;
    resp = await send(false);
  }

  if (resp.status >= 400) {
    throw Object.assign(new Error(formatUpstreamImageError(resp.status, resp.text, ctx.knownSecrets)), {
      statusCode: resp.status,
    });
  }

  const parsed = JSON.parse(resp.text) as Record<string, unknown>;
  const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  const images: GeneratedImageItem[] = [];
  const texts: string[] = [];

  for (const cand of candidates) {
    const content = (cand as Record<string, unknown>)?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const p of parts) {
      if (!p || typeof p !== 'object') continue;
      const pr = p as Record<string, unknown>;
      const inline = (pr.inlineData || pr.inline_data) as Record<string, unknown> | undefined;
      if (inline && typeof inline.data === 'string' && inline.data.length > 0) {
        const mimeType =
          typeof inline.mimeType === 'string'
            ? inline.mimeType
            : typeof inline.mime_type === 'string'
              ? inline.mime_type
              : 'image/png';
        images.push({ mimeType, base64Data: inline.data });
      } else if (typeof pr.text === 'string' && pr.text.trim()) {
        const extracted = extractImagesFromText(pr.text);
        if (extracted.length > 0) {
          images.push(...extracted);
          const cleaned = stripEmbeddedImageDataFromText(pr.text);
          if (cleaned) texts.push(cleaned);
        } else {
          texts.push(pr.text.trim());
        }
      }
    }
  }

  const joinedText = texts.join('\n').trim() || undefined;
  return { images, text: joinedText, retried: resp.retried, aspectRatioRetried };
}

async function callOpenAIImages(ctx: {
  relay: Relay;
  model: string;
  prompt: string;
  size?: string;
  aspectRatio?: string;
  count: number;
  inputImage?: InputImageData;
  extra: Record<string, unknown>;
  knownSecrets: string[];
  signal?: AbortSignal;
}): Promise<RawUpstreamImageResult> {
  const isEdit = Boolean(ctx.inputImage);
  const url = buildUpstreamUrl(
    ctx.relay.baseUrl,
    'openai',
    isEdit ? '/v1/images/edits' : '/v1/images/generations'
  );

  const send = async (includeAspectRatio: boolean, sizeOverride?: string) => {
    const fields: Record<string, unknown> = {
      model: ctx.model,
      prompt: ctx.prompt,
      n: ctx.count,
      ...ctx.extra,
    };
    const effectiveSize = sizeOverride ?? ctx.size;
    if (effectiveSize) fields.size = effectiveSize;
    if (includeAspectRatio && ctx.aspectRatio) {
      fields.aspect_ratio = ctx.aspectRatio;
    } else if (!includeAspectRatio) {
      delete fields.aspect_ratio;
    }

    let body: Buffer;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${ctx.relay.apiKey}`,
    };

    if (isEdit && ctx.inputImage) {
      const form = buildMultipartFormData(fields, {
        name: 'image',
        filename: ctx.inputImage.filename,
        contentType: ctx.inputImage.mimeType,
        data: ctx.inputImage.buffer,
      });
      body = form.body;
      headers['Content-Type'] = form.contentType;
    } else {
      body = Buffer.from(JSON.stringify(fields), 'utf-8');
      headers['Content-Type'] = 'application/json';
    }

    const { res, retried } = await requestUpstreamWithSingleRetry({
      url,
      method: 'POST',
      headers,
      body,
      signal: ctx.signal,
    });
    const status = res.statusCode || 502;
    const buf = await readStreamToBuffer(res);
    return { status, text: buf.toString('utf-8'), retried };
  };

  let includeRatio = Boolean(ctx.aspectRatio);
  let currentSize = ctx.size;
  let sizeRetried = false;
  let aspectRatioRetried = false;
  let resp = await send(includeRatio, currentSize);

  // 尺寸档位换算与 aspect_ratio 去除各最多回退 1 次，互不冲突
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!sizeRetried && currentSize && isImageSizeRejection(resp.status, resp.text)) {
      const fallbackSize = resolveTierToPixelSize(currentSize, ctx.aspectRatio);
      if (fallbackSize && fallbackSize !== currentSize) {
        sizeRetried = true;
        currentSize = fallbackSize;
        resp = await send(includeRatio, currentSize);
        continue;
      }
    }
    if (!aspectRatioRetried && includeRatio && isAspectRatioRejection(resp.status, resp.text)) {
      aspectRatioRetried = true;
      includeRatio = false;
      resp = await send(includeRatio, currentSize);
      continue;
    }
    break;
  }

  if (resp.status >= 400) {
    throw Object.assign(new Error(formatUpstreamImageError(resp.status, resp.text, ctx.knownSecrets)), {
      statusCode: resp.status,
    });
  }

  const parsed = JSON.parse(resp.text) as Record<string, unknown>;
  const dataArr = Array.isArray(parsed.data) ? parsed.data : [];
  const images: GeneratedImageItem[] = [];

  for (const entry of dataArr) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const revisedPrompt = typeof rec.revised_prompt === 'string' ? rec.revised_prompt : undefined;
    if (typeof rec.b64_json === 'string' && rec.b64_json.trim()) {
      const buf = Buffer.from(rec.b64_json, 'base64');
      images.push({
        mimeType: detectMimeTypeFromBuffer(buf),
        base64Data: rec.b64_json.trim(),
        revisedPrompt,
      });
    } else if (typeof rec.url === 'string' && rec.url.trim()) {
      images.push({
        mimeType: 'image/png',
        url: rec.url.trim(),
        revisedPrompt,
      });
    }
  }

  return { images, retried: resp.retried || sizeRetried, aspectRatioRetried };
}

async function callOpenAIChatImage(ctx: {
  relay: Relay;
  model: string;
  prompt: string;
  size?: string;
  aspectRatio?: string;
  inputImage?: InputImageData;
  extra: Record<string, unknown>;
  knownSecrets: string[];
  signal?: AbortSignal;
}): Promise<RawUpstreamImageResult> {
  const url = buildUpstreamUrl(ctx.relay.baseUrl, 'openai', '/v1/chat/completions');

  const userContent = ctx.inputImage
    ? [
        { type: 'text', text: ctx.prompt },
        {
          type: 'image_url',
          image_url: { url: `data:${ctx.inputImage.mimeType};base64,${ctx.inputImage.base64Data}` },
        },
      ]
    : ctx.prompt;

  const send = async (includeAspectRatio: boolean) => {
    const payload: Record<string, unknown> = {
      model: ctx.model,
      messages: [{ role: 'user', content: userContent }],
      stream: false,
      ...ctx.extra,
    };
    if (ctx.size) payload.size = ctx.size;
    if (includeAspectRatio && ctx.aspectRatio) {
      payload.aspect_ratio = ctx.aspectRatio;
    } else if (!includeAspectRatio) {
      delete payload.aspect_ratio;
    }

    const { res, retried } = await requestUpstreamWithSingleRetry({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.relay.apiKey}`,
      },
      body: Buffer.from(JSON.stringify(payload), 'utf-8'),
      signal: ctx.signal,
    });
    const status = res.statusCode || 502;
    const buf = await readStreamToBuffer(res);
    return { status, text: buf.toString('utf-8'), retried };
  };

  let aspectRatioRetried = false;
  let resp = await send(Boolean(ctx.aspectRatio));
  if (ctx.aspectRatio && isAspectRatioRejection(resp.status, resp.text)) {
    aspectRatioRetried = true;
    resp = await send(false);
  }

  if (resp.status >= 400) {
    throw Object.assign(new Error(formatUpstreamImageError(resp.status, resp.text, ctx.knownSecrets)), {
      statusCode: resp.status,
    });
  }

  const parsed = JSON.parse(resp.text) as Record<string, unknown>;
  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  const images: GeneratedImageItem[] = [];
  const texts: string[] = [];

  for (const ch of choices) {
    const msg = (ch as Record<string, unknown>)?.message as Record<string, unknown> | undefined;
    if (!msg) continue;

    // 兼容扩展字段 message.images
    if (Array.isArray(msg.images)) {
      for (const img of msg.images) {
        if (typeof img === 'string') {
          images.push(...extractImagesFromText(img));
        } else if (img && typeof img === 'object') {
          const r = img as Record<string, unknown>;
          const imgUrlObj = r.image_url as Record<string, unknown> | undefined;
          const rawUrl = typeof r.url === 'string' ? r.url : typeof imgUrlObj?.url === 'string' ? imgUrlObj.url : '';
          if (rawUrl) images.push(...extractImagesFromText(rawUrl));
          if (typeof r.b64_json === 'string' && r.b64_json.trim()) {
            const buf = Buffer.from(r.b64_json, 'base64');
            images.push({ mimeType: detectMimeTypeFromBuffer(buf), base64Data: r.b64_json.trim() });
          }
        }
      }
    }

    if (typeof msg.content === 'string') {
      texts.push(msg.content);
      images.push(...extractImagesFromText(msg.content));
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        const pr = part as Record<string, unknown>;
        if (typeof pr.text === 'string') {
          texts.push(pr.text);
          images.push(...extractImagesFromText(pr.text));
        } else if (pr.type === 'image_url' && pr.image_url && typeof pr.image_url === 'object') {
          const u = (pr.image_url as Record<string, unknown>).url;
          if (typeof u === 'string') images.push(...extractImagesFromText(u));
        }
      }
    }
  }

  return {
    images,
    text: texts.join('\n').trim() || undefined,
    retried: resp.retried,
    aspectRatioRetried,
  };
}

/**
 * 执行一次完整的生图流程：
 * 1. 参数合并与扩展参数类型解析
 * 2. 按协议模式（gemini-native / openai-images / openai-chat）发起上游请求
 * 3. aspect_ratio 拒收时自动移除重试 1 次
 * 4. 按 convertUrlToBase64 开关将图片 URL 下载转为 base64 图片数据
 * 5. 按需落盘保存至默认图片保存目录
 * 6. 统一写入 LogStore 且全程脱敏 API Key
 */
export async function executeImageGeneration(opts: ExecuteImageGenOptions): Promise<ImageTestResult> {
  const startMs = Date.now();
  const knownSecrets = opts.knownSecrets || [opts.relay.apiKey].filter(Boolean);
  const effectiveApiMode = resolveImageApiMode(opts.apiMode, opts.relay.protocol);
  const requestModelLabel = opts.requestModelLabel || opts.model;
  const count = Math.min(4, Math.max(1, Math.floor(opts.count || 1)));

  if (!opts.relay.enabled) {
    throw new Error(`生图中转站「${opts.relay.name}」已被停用，请先启用或更换中转站`);
  }
  if (!opts.model.trim()) {
    throw new Error('尚未指定生图模型名称，请在「生图设置」中选择或填写模型');
  }
  if (!opts.prompt.trim()) {
    throw new Error('生图提示词（prompt）不能为空');
  }

  let retried = false;
  let aspectRatioRetried = false;

  try {
    const { size, aspectRatio, extra } = resolveEffectiveImageParams(
      { size: opts.size, aspectRatio: opts.aspectRatio },
      opts.config
    );

    let rawResult: RawUpstreamImageResult;
    if (effectiveApiMode === 'gemini-native') {
      rawResult = await callGeminiNativeImage({
        relay: opts.relay,
        model: opts.model.trim(),
        prompt: opts.prompt.trim(),
        size,
        aspectRatio,
        inputImage: opts.inputImage,
        extra,
        knownSecrets,
        signal: opts.signal,
      });
    } else if (effectiveApiMode === 'openai-images') {
      rawResult = await callOpenAIImages({
        relay: opts.relay,
        model: opts.model.trim(),
        prompt: opts.prompt.trim(),
        size,
        aspectRatio,
        count,
        inputImage: opts.inputImage,
        extra,
        knownSecrets,
        signal: opts.signal,
      });
    } else {
      rawResult = await callOpenAIChatImage({
        relay: opts.relay,
        model: opts.model.trim(),
        prompt: opts.prompt.trim(),
        size,
        aspectRatio,
        inputImage: opts.inputImage,
        extra,
        knownSecrets,
        signal: opts.signal,
      });
    }

    retried = rawResult.retried;
    aspectRatioRetried = rawResult.aspectRatioRetried;

    if (rawResult.images.length === 0) {
      throw new Error(
        rawResult.text
          ? `上游未返回图片数据，仅返回文本：${rawResult.text.slice(0, 160)}`
          : '上游请求成功但未返回任何图片数据，请检查生图模型名称或接口模式是否正确'
      );
    }

    const processed: GeneratedImageItem[] = [];
    for (let i = 0; i < rawResult.images.length; i++) {
      const item: GeneratedImageItem = { ...rawResult.images[i] };

      // 仅当开关开启且上游仅返回图片链接时下载转成图片数据
      if (!item.base64Data && item.url && opts.config.convertUrlToBase64) {
        const downloaded = await downloadImageAsBase64(item.url, { signal: opts.signal, allowLoopbackForTest: opts.allowLoopbackForTest });
        item.base64Data = downloaded.base64Data;
        item.mimeType = downloaded.mimeType;
      }

      if (opts.saveToDisk && item.base64Data && opts.config.saveDir) {
        item.savedPath = saveImageToDisk(item.base64Data, item.mimeType, {
          saveDir: opts.config.saveDir,
          outputPath: opts.outputPath,
          index: i,
        });
      }

      processed.push(item);
    }

    const durationMs = Date.now() - startMs;
    opts.logStore?.append(
      {
        modelId: requestModelLabel,
        upstreamModelId: opts.model.trim(),
        relayId: opts.relay.id,
        relayName: opts.relay.name,
        protocol: opts.relay.protocol,
        stream: false,
        statusCode: 200,
        ok: true,
        retried: retried || aspectRatioRetried,
        durationMs,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requestSource: 'image',
      },
      knownSecrets
    );

    return {
      ok: true,
      model: opts.model.trim(),
      relayName: opts.relay.name,
      apiMode: effectiveApiMode,
      images: processed,
      text: rawResult.text,
      durationMs,
      aspectRatioRetried,
    };
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode || 502;
    const friendly = friendlyErrorMessage(err, knownSecrets);
    const durationMs = Date.now() - startMs;
    opts.logStore?.append(
      {
        modelId: requestModelLabel,
        upstreamModelId: opts.model.trim(),
        relayId: opts.relay.id,
        relayName: opts.relay.name,
        protocol: opts.relay.protocol,
        stream: false,
        statusCode,
        ok: false,
        retried: retried || aspectRatioRetried,
        durationMs,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requestSource: 'image',
        errorMessage: friendly,
      },
      knownSecrets
    );
    throw Object.assign(new Error(friendly), { statusCode });
  }
}

export function resolveEffectiveTarget(
  kind: 'native' | 'mcp',
  config: ImageGenConfig,
  relays: Relay[]
): { target: ImageTargetConfig; relay: Relay; model: string } {
  const rawTarget: ImageTargetConfig =
    kind === 'mcp' && config.mcp.followNative ? config.native : config[kind];

  if (!rawTarget.relayId) {
    throw Object.assign(
      new Error(`尚未为${kind === 'native' ? '原生生图' : 'MCP 生图工具'}选择中转站，请前往「生图设置」配置`),
      { statusCode: 503 }
    );
  }
  const relay = relays.find((r) => r.id === rawTarget.relayId);
  if (!relay) {
    throw Object.assign(
      new Error(`找不到${kind === 'native' ? '原生生图' : 'MCP 生图工具'}绑定的中转站，请在「生图设置」重新选择`),
      { statusCode: 502 }
    );
  }
  if (!relay.enabled) {
    throw Object.assign(new Error(`生图中转站「${relay.name}」已被停用，请先启用或更换`), { statusCode: 503 });
  }
  const model = (rawTarget.model || '').trim();
  if (!model) {
    throw Object.assign(
      new Error(`尚未填写${kind === 'native' ? '原生生图' : 'MCP 生图工具'}使用的模型名称`),
      { statusCode: 503 }
    );
  }
  return { target: rawTarget, relay, model };
}

/** 将核心生图结果封装为 Gemini GenerateContentResponse 或 :predict 响应 */
export function buildNativeGeminiImageResponse(
  result: ImageTestResult,
  isPredict: boolean
): Record<string, unknown> {
  if (isPredict) {
    return {
      predictions: result.images.map((img) => ({
        bytesBase64Encoded: img.base64Data || '',
        mimeType: img.mimeType,
        ...(img.url && !img.base64Data ? { imageUri: img.url } : {}),
        ...(img.revisedPrompt ? { prompt: img.revisedPrompt } : {}),
      })),
    };
  }

  const parts: Array<Record<string, unknown>> = [];
  if (result.text) {
    parts.push({ text: result.text });
  }
  for (const img of result.images) {
    if (img.base64Data) {
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64Data,
        },
      });
    } else if (img.url) {
      parts.push({
        text: `![generated image](${img.url})`,
      });
    }
  }
  if (parts.length === 0) {
    parts.push({ text: '已完成生图，但未返回可显示的内容。' });
  }

  return {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts,
        },
        finishReason: 'STOP',
      },
    ],
  };
}
