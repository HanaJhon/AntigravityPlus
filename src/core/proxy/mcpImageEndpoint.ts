import type http from 'node:http';
import type { AppStore } from '../store';
import type { LogStore } from '../logStore';
import { friendlyErrorMessage } from '../../shared/redact';
import { executeImageGeneration, readInputImageFile, resolveEffectiveTarget } from './imageGen';
import { readRequestBody } from './proxyHttp';

const MCP_GENERATE_IMAGE_TOOL = {
  name: 'generate_image',
  description:
    '使用 Antigravity++ 配置的生图模型生成图片或基于本地参考图进行改图。支持文生图、参考图编辑、自定义尺寸与画面比例，并自动保存图片到默认图片目录。input_image_path 必须位于默认保存目录内且为 PNG/JPEG/WebP/GIF 图片；output_path 必须位于默认保存目录内。',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: '生图或改图的画面描述提示词（必填）',
      },
      size: {
        type: 'string',
        description: '可选：单次指定的图片尺寸或分辨率档位（如 1K、2K、4K、8K、1024x1024、1536x1024）；留空或 auto 时使用全局默认尺寸',
      },
      aspect_ratio: {
        type: 'string',
        description: '可选：单次指定的画面比例（如 1:1、16:9、9:16、4:3、3:4、3:2、2:3、5:4、4:5、21:9、4:1、1:4、8:1、1:8）；留空时使用全局默认比例',
      },
      input_image_path: {
        type: 'string',
        description: '可选：本地参考图绝对路径，提供后将自动进入改图/图生图模式',
      },
      output_path: {
        type: 'string',
        description: '可选：指定保存路径（绝对路径或相对默认保存目录的路径）',
      },
      count: {
        type: 'integer',
        minimum: 1,
        maximum: 4,
        description: '可选：生成图片数量（1 到 4，默认 1）',
      },
    },
    required: ['prompt'],
  },
};

export async function handleMcpImageRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  store: AppStore,
  logStore: LogStore
): Promise<void> {
  if (method === 'GET' || method === 'DELETE') {
    res.writeHead(405, {
      Allow: 'POST',
      'Content-Type': 'application/json; charset=utf-8',
      Connection: 'close',
    });
    res.end(JSON.stringify({ error: 'Method Not Allowed' }));
    return;
  }

  if (method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', Connection: 'close' });
    res.end();
    return;
  }

  const sendJsonRpc = (statusCode: number, bodyObj: unknown) => {
    if (res.writableEnded || res.destroyed) return;
    const buf = Buffer.from(JSON.stringify(bodyObj), 'utf-8');
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(buf.length),
      Connection: 'close',
    });
    res.end(buf);
  };

  let rawBody: Buffer;
  try {
    rawBody = await readRequestBody(req);
  } catch (err) {
    const code = (err as { statusCode?: number }).statusCode || 400;
    sendJsonRpc(code, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: friendlyErrorMessage(err, store.getKnownSecrets()) },
    });
    return;
  }

  let rpc: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody.toString('utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON-RPC 请求体必须是对象');
    }
    rpc = parsed as Record<string, unknown>;
  } catch {
    sendJsonRpc(400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: 无效的 JSON-RPC 请求' },
    });
    return;
  }

  const id = rpc.id !== undefined ? rpc.id : null;
  const rpcMethod = typeof rpc.method === 'string' ? rpc.method : '';
  const params =
    rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
      ? (rpc.params as Record<string, unknown>)
      : {};

  // 通知类消息（无 id，如 notifications/initialized）按 Streamable HTTP 规范返回 202
  if (rpc.id === undefined || rpcMethod === 'notifications/initialized') {
    res.writeHead(202, { Connection: 'close' });
    res.end();
    return;
  }

  if (rpcMethod === 'initialize') {
    const clientVersion =
      typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : '2025-03-26';
    sendJsonRpc(200, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'antigravity-plus-image',
          version: '1.0.0',
        },
      },
    });
    return;
  }

  if (rpcMethod === 'ping') {
    sendJsonRpc(200, { jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (rpcMethod === 'tools/list') {
    sendJsonRpc(200, {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [MCP_GENERATE_IMAGE_TOOL],
      },
    });
    return;
  }

  if (rpcMethod === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name : '';
    if (toolName !== 'generate_image') {
      sendJsonRpc(200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `未知工具：${toolName}` },
      });
      return;
    }

    const args =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    const knownSecrets = store.getKnownSecrets();
    const abortController = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) {
        throw new Error('缺少必填参数 prompt（生图描述词）');
      }
      const size = typeof args.size === 'string' ? args.size : undefined;
      const aspectRatio =
        typeof args.aspect_ratio === 'string'
          ? args.aspect_ratio
          : typeof args.aspectRatio === 'string'
            ? args.aspectRatio
            : undefined;
      const outputPath = typeof args.output_path === 'string' ? args.output_path : undefined;
      const countRaw = args.count !== undefined ? Number(args.count) : 1;
      const count = Number.isInteger(countRaw) && countRaw >= 1 && countRaw <= 4 ? countRaw : 1;

      const inputImagePath =
        typeof args.input_image_path === 'string' && args.input_image_path.trim()
          ? args.input_image_path.trim()
          : undefined;

      const data = store.getData();
      const inputImage = inputImagePath ? readInputImageFile(inputImagePath, data.imageGen.saveDir) : undefined;
      const { target, relay, model } = resolveEffectiveTarget('mcp', data.imageGen, data.relays);
      const result = await executeImageGeneration({
        relay,
        model,
        apiMode: target.apiMode,
        prompt,
        size,
        aspectRatio,
        count,
        inputImage,
        saveToDisk: true,
        outputPath,
        config: data.imageGen,
        logStore: logStore,
        knownSecrets,
        requestModelLabel: `mcp:${model}`,
        signal: abortController.signal,
      });

      const lines: string[] = [
        `生图成功（模型：${result.model}，中转站：${result.relayName}，耗时：${result.durationMs}ms，共 ${result.images.length} 张）`,
      ];
      if (result.aspectRatioRetried) {
        lines.push('提示：上游模型不支持 aspect_ratio 参数，已自动移除比例参数重试并成功出图。');
      }
      result.images.forEach((img, idx) => {
        if (img.savedPath) {
          lines.push(`图片 ${idx + 1} 保存路径：${img.savedPath}`);
        } else if (img.url) {
          lines.push(`图片 ${idx + 1} 链接：${img.url}`);
        }
        if (img.revisedPrompt) {
          lines.push(`图片 ${idx + 1} 优化提示词：${img.revisedPrompt}`);
        }
      });

      const content: Array<Record<string, unknown>> = [{ type: 'text', text: lines.join('\n') }];
      for (const img of result.images) {
        if (img.base64Data) {
          content.push({
            type: 'image',
            data: img.base64Data,
            mimeType: img.mimeType,
          });
        }
      }

      sendJsonRpc(200, {
        jsonrpc: '2.0',
        id,
        result: {
          content,
          isError: false,
        },
      });
    } catch (err) {
      const friendly = friendlyErrorMessage(err, knownSecrets);
      sendJsonRpc(200, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `生图失败：${friendly}` }],
          isError: true,
        },
      });
    }
    return;
  }

  sendJsonRpc(200, {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${rpcMethod}` },
  });
}
