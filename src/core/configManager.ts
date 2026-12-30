import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigBackupItem,
  ImportPreview,
  OFFICIAL_PROFILE_ID,
  Profile,
  ProfileModel,
  RealAntigravityConfigStatus,
  RealConfigMode,
  Relay,
  RelayProtocol,
} from '../shared/types';
import { isLoopbackUrl, maskApiKey, normalizeBaseUrl } from '../shared/redact';
import { AppStore, atomicWriteFileSync } from './store';
import { formatTimestampForFilename } from './formatTimestamp';
import { THINKING_LEVELS, buildThinkingVariantModelId, formatVariantDisplayName, getModelThinkingSpec, parseThinkingVariantModelId, ThinkingLevel } from '../shared/thinkingCatalog';

export function expandProfileModelsForConfig(profile: Profile): { list: Array<Record<string, unknown>>; defaultModelId: string } {
  const list: Array<Record<string, unknown>> = [];
  for (const m of profile.models.filter((x) => x.enabled && x.modelId.trim())) {
    const levels = THINKING_LEVELS.filter((level) => m.exposeThinkingLevels?.includes(level));
    const common = { maxTokens: m.maxTokens ?? 1048576, maxOutputTokens: m.maxOutputTokens ?? 65536, supportsImages: m.supportsImages ?? true };
    if (!levels.length) { list.push({ modelId: m.modelId, ...common }); continue; }
    const spec = getModelThinkingSpec(m.modelId);
    const baseDefault = m.thinkingLevel ?? spec.defaultLevel;
    if (!baseDefault || !levels.includes(baseDefault)) list.push({ modelId: m.modelId, ...common });
    for (const level of levels) list.push({ modelId: buildThinkingVariantModelId(m.modelId, level), displayName: formatVariantDisplayName(m.modelId, level), ...(spec.provider !== 'unknown' ? { provider: spec.provider } : {}), ...common, supportsThinking: level !== 'off' });
  }
  const requested = profile.defaultModelId?.trim();
  const entry = profile.models.find((m) => m.enabled && m.modelId === requested);
  const preferred = entry && entry.exposeThinkingLevels?.length && (entry.thinkingLevel ?? getModelThinkingSpec(entry.modelId).defaultLevel);
  const defaultModelId = requested && list.some((x) => x.modelId === requested) ? requested : preferred && list.some((x) => x.modelId === buildThinkingVariantModelId(requested!, preferred)) ? buildThinkingVariantModelId(requested!, preferred) : String(list[0]?.modelId || '');
  return { list, defaultModelId };
}

function isPointingToLocalProxy(urlStr: string, proxyPort: number): boolean {
  if (!urlStr) return false;
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return false;
    const port = u.port || '80';
    if (port !== String(proxyPort)) return false;
    return u.pathname === '' || u.pathname === '/';
  } catch {
    return false;
  }
}

export function getDefaultAntigravityConfigPath(): string {
  if (process.env.ANTIGRAVITY_CONFIG_PATH) {
    return process.env.ANTIGRAVITY_CONFIG_PATH;
  }
  return path.join(os.homedir(), '.gemini', 'config', 'config.json');
}

export class AntigravityConfigManager {
  readonly configPath: string;
  readonly backupDir: string;

  constructor(configPath: string, backupDir: string) {
    this.configPath = configPath;
    this.backupDir = backupDir;
    fs.mkdirSync(this.backupDir, { recursive: true });
  }

  /** 读取原始 config.json 对象；文件不存在时返回空对象 */
  readRawConfig(): Record<string, unknown> {
    if (!fs.existsSync(this.configPath)) {
      return {};
    }
    const text = fs.readFileSync(this.configPath, 'utf-8').replace(/^\uFEFF/, '');
    if (!text.trim()) return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Antigravity 配置文件格式异常（顶层不是 JSON 对象）');
    }
    return parsed as Record<string, unknown>;
  }

  /** 备份当前 config.json 到带时间戳的文件 */
  createBackup(reason = 'switch'): ConfigBackupItem | null {
    if (!fs.existsSync(this.configPath)) {
      return null;
    }
    fs.mkdirSync(this.backupDir, { recursive: true });
    const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'backup';
    const filename = `config-${formatTimestampForFilename()}-${safeReason}.json`;
    const fullPath = path.join(this.backupDir, filename);
    const content = fs.readFileSync(this.configPath, 'utf-8');
    atomicWriteFileSync(fullPath, content);
    const stat = fs.statSync(fullPath);
    return {
      filename,
      fullPath,
      createdAt: stat.mtimeMs,
      sizeBytes: stat.size,
    };
  }

  listBackups(): ConfigBackupItem[] {
    if (!fs.existsSync(this.backupDir)) return [];
    const files = fs.readdirSync(this.backupDir).filter((f) => f.endsWith('.json'));
    const items: ConfigBackupItem[] = [];
    for (const filename of files) {
      const fullPath = path.join(this.backupDir, filename);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile()) {
          items.push({
            filename,
            fullPath,
            createdAt: stat.mtimeMs,
            sizeBytes: stat.size,
          });
        }
      } catch {
        // ignore unreadable file
      }
    }
    return items.sort((a, b) => b.createdAt - a.createdAt || b.filename.localeCompare(a.filename));
  }

  restoreBackup(filename: string): ConfigBackupItem | null {
    // 防止路径穿越
    const safeName = path.basename(filename);
    const srcPath = path.join(this.backupDir, safeName);
    if (!fs.existsSync(srcPath)) {
      throw new Error('找不到对应的备份文件');
    }
    const content = fs.readFileSync(srcPath, 'utf-8');
    // 校验备份文件是合法 JSON
    JSON.parse(content);
    const preRestoreBackup = this.createBackup('before-restore');
    atomicWriteFileSync(this.configPath, content);
    return preRestoreBackup;
  }

  /**
   * 严格无损应用情景方案到 Antigravity config.json：
   * - 切换前自动备份
   * - 仅更新顶层 `gateway` 与 `models`，完整保留 `plugins`、`sidecars`、`userSettings` 及任何其他字段
   */
  applyProfile(
    profile: Profile,
    options: { proxyPort: number; localToken: string }
  ): { backup: ConfigBackupItem | null } {
    const raw = this.readRawConfig();
    const backup = this.createBackup(profile.isBuiltinOfficial ? 'official' : 'profile');

    const existingGateway =
      raw.gateway && typeof raw.gateway === 'object' && !Array.isArray(raw.gateway)
        ? { ...(raw.gateway as Record<string, unknown>) }
        : {};

    if (profile.isBuiltinOfficial || profile.id === OFFICIAL_PROFILE_ID) {
      const nextConfig: Record<string, unknown> = {
        ...raw,
        gateway: {
          ...existingGateway,
          enabled: false,
        },
      };
      atomicWriteFileSync(this.configPath, JSON.stringify(nextConfig, null, 2));
      return { backup };
    }

    const enabledModels = profile.models.filter((m) => m.enabled && m.modelId.trim());
    const expanded = expandProfileModelsForConfig(profile);
    if (enabledModels.length === 0) {
      throw new Error('当前方案至少需要勾选 1 个模型，才能应用到 Antigravity');
    }

    const defaultModelId = expanded.defaultModelId;

    const existingModelsObj =
      raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)
        ? (raw.models as Record<string, unknown>)
        : {};

    const nextConfig: Record<string, unknown> = {
      ...raw,
      gateway: {
        ...existingGateway,
        enabled: true,
        url: `http://127.0.0.1:${options.proxyPort}`,
        wireProtocol: 'genai',
        apiKey: options.localToken,
        customHeaders: {
          'x-goog-api-key': options.localToken,
        },
      },
      models: {
        ...existingModelsObj,
        defaultModelId,
        list: expanded.list,
      },
    };

    atomicWriteFileSync(this.configPath, JSON.stringify(nextConfig, null, 2));
    return { backup };
  }

  /** 读取现有 Antigravity config.json 生成导入预览（检测环回地址避免死循环） */
  previewImport(): ImportPreview {
    if (!fs.existsSync(this.configPath)) {
      return {
        configExists: false,
        configPath: this.configPath,
        gatewayEnabled: false,
        gatewayUrl: '',
        hasApiKey: false,
        maskedApiKey: '',
        rawApiKey: '',
        wireProtocol: '',
        isLoopback: false,
        models: [],
      };
    }

    const raw = this.readRawConfig();
    const gw = (raw.gateway && typeof raw.gateway === 'object' ? raw.gateway : {}) as Record<string, unknown>;
    const modelsObj = (raw.models && typeof raw.models === 'object' ? raw.models : {}) as Record<string, unknown>;
    const rawList = Array.isArray(modelsObj.list) ? modelsObj.list : [];

    const gatewayUrl = typeof gw.url === 'string' ? gw.url.trim() : '';
    const rawApiKey = typeof gw.apiKey === 'string' ? gw.apiKey.trim() : '';
    const loopback = isLoopbackUrl(gatewayUrl);

    const models = rawList
      .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
      .map((item) => ({
        modelId: String(item.modelId || '').trim(),
        maxTokens: typeof item.maxTokens === 'number' ? item.maxTokens : undefined,
        maxOutputTokens: typeof item.maxOutputTokens === 'number' ? item.maxOutputTokens : undefined,
        supportsImages: typeof item.supportsImages === 'boolean' ? item.supportsImages : undefined,
      }))
      .filter((m) => m.modelId.length > 0);

    return {
      configExists: true,
      configPath: this.configPath,
      gatewayEnabled: Boolean(gw.enabled),
      gatewayUrl,
      hasApiKey: rawApiKey.length > 0,
      maskedApiKey: maskApiKey(rawApiKey),
      rawApiKey,
      wireProtocol: typeof gw.wireProtocol === 'string' ? gw.wireProtocol : '',
      isLoopback: loopback,
      loopbackWarning: loopback
        ? `检测到当前配置指向本机代理（${gatewayUrl}）。为避免「自己连自己」造成死循环，请填写上游中转站的真实网址（例如 https://api.example.com）。`
        : undefined,
      defaultModelId: typeof modelsObj.defaultModelId === 'string' ? modelsObj.defaultModelId : undefined,
      models,
    };
  }

  /**
   * 根据预览和用户确认的参数构造导入的中转站与情景方案对象。
   * 强校验：禁止把本机环回地址导入为上游中转站！
   */
  buildImportedEntities(params: {
    relayName: string;
    protocol: RelayProtocol;
    upstreamBaseUrl: string;
    apiKey?: string;
    profileName: string;
  }): { relayInput: Omit<Relay, 'id'>; profileModels: ProfileModel[]; defaultModelId?: string } {
    const preview = this.previewImport();
    const baseUrl = normalizeBaseUrl(params.upstreamBaseUrl || preview.gatewayUrl);
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      throw new Error('请填写有效的上游中转站网址（以 https:// 或 http:// 开头）');
    }
    if (isLoopbackUrl(baseUrl)) {
      throw new Error('不能把本机地址（127.0.0.1 / localhost）填作上游中转站，否则会造成死循环，请填写中转站的真实网址');
    }

    const apiKey = (params.apiKey !== undefined && params.apiKey.trim() !== ''
      ? params.apiKey
      : preview.rawApiKey
    ).trim();

    if (!apiKey) {
      throw new Error('未能从原配置读取到 API Key，请手动填写');
    }

    const profileModels: ProfileModel[] = preview.models.map((m) => ({
      modelId: m.modelId,
      enabled: true,
      maxTokens: m.maxTokens ?? 1048576,
      maxOutputTokens: m.maxOutputTokens ?? 65536,
      supportsImages: m.supportsImages ?? true,
    }));

    return {
      relayInput: {
        name: params.relayName.trim() || '导入的中转站',
        protocol: params.protocol,
        baseUrl,
        apiKey,
        enabled: true,
        note: '从现有 Antigravity 配置一键导入',
      },
      profileModels,
      defaultModelId: preview.defaultModelId || profileModels[0]?.modelId,
    };
  }

  /**
   * 纯只读检查真实 Antigravity config.json，与当前软件选中的 activeProfile 逐项比对。
   * 绝不写入文件，配置文件缺失或格式异常时优雅降级不抛错。
   */
  inspectRealConfig(
    activeProfile: Profile | undefined,
    options: { proxyPort: number; localToken: string }
  ): RealAntigravityConfigStatus {
    const isOfficialProfile =
      !activeProfile || Boolean(activeProfile.isBuiltinOfficial) || activeProfile.id === OFFICIAL_PROFILE_ID;
    const expectedUrl = `http://127.0.0.1:${options.proxyPort}`;

    if (!fs.existsSync(this.configPath)) {
      return {
        configExists: false,
        configPath: this.configPath,
        mode: 'official',
        gatewayEnabled: false,
        gatewayUrl: '',
        wireProtocol: '',
        tokenMatches: false,
        defaultModelId: '',
        modelIds: [],
        aligned: isOfficialProfile,
        mismatchReasons: isOfficialProfile
          ? []
          : ['未找到 Antigravity 配置文件，当前自定义方案尚未写入 Antigravity'],
      };
    }

    let raw: Record<string, unknown>;
    try {
      raw = this.readRawConfig();
    } catch {
      return {
        configExists: true,
        configPath: this.configPath,
        mode: 'official',
        gatewayEnabled: false,
        gatewayUrl: '',
        wireProtocol: '',
        tokenMatches: false,
        defaultModelId: '',
        modelIds: [],
        aligned: false,
        mismatchReasons: ['Antigravity 配置文件格式异常，无法解析，请检查 config.json 或从备份还原'],
      };
    }

    const gw =
      raw.gateway && typeof raw.gateway === 'object' && !Array.isArray(raw.gateway)
        ? (raw.gateway as Record<string, unknown>)
        : {};
    const modelsObj =
      raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)
        ? (raw.models as Record<string, unknown>)
        : {};
    const customHeaders =
      gw.customHeaders && typeof gw.customHeaders === 'object' && !Array.isArray(gw.customHeaders)
        ? (gw.customHeaders as Record<string, unknown>)
        : {};

    const gatewayEnabled = gw.enabled === true;
    const gatewayUrl = typeof gw.url === 'string' ? gw.url.trim() : '';
    const wireProtocol = typeof gw.wireProtocol === 'string' ? gw.wireProtocol.trim() : '';
    const rawApiKey = typeof gw.apiKey === 'string' ? gw.apiKey.trim() : '';
    const headerToken =
      typeof customHeaders['x-goog-api-key'] === 'string'
        ? (customHeaders['x-goog-api-key'] as string).trim()
        : '';

    const pointsToLocalPort = isPointingToLocalProxy(gatewayUrl, options.proxyPort);
    const tokenMatches =
      Boolean(options.localToken) &&
      rawApiKey === options.localToken &&
      (!headerToken || headerToken === options.localToken);

    let mode: RealConfigMode;
    if (!gatewayEnabled) {
      mode = 'official';
    } else if (pointsToLocalPort && tokenMatches) {
      mode = 'managed-proxy';
    } else {
      mode = 'external-gateway';
    }

    const defaultModelId =
      typeof modelsObj.defaultModelId === 'string' ? modelsObj.defaultModelId.trim() : '';
    const rawList = Array.isArray(modelsObj.list) ? modelsObj.list : [];
    const modelIds = rawList
      .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
      .map((item) => String(item.modelId || '').trim())
      .filter((id) => id.length > 0);

    const mismatchReasons: string[] = [];

    if (isOfficialProfile) {
      if (mode !== 'official') {
        mismatchReasons.push(
          `Antigravity++ 选中的是「官方原版」，但 Antigravity 真实配置当前开启了中转站网关（${gatewayUrl || '未填写地址'}）`
        );
        if (mode === 'external-gateway' && !pointsToLocalPort && gatewayUrl) {
          mismatchReasons.push(
            `Antigravity 当前正在走外部代理 ${gatewayUrl}，而不是 Antigravity++ 的本地代理 ${expectedUrl}`
          );
        }
      }
    } else if (activeProfile) {
      if (mode === 'official') {
        mismatchReasons.push(
          `Antigravity++ 选中的是方案「${activeProfile.name}」，但 Antigravity 真实配置当前处于官方直连状态（未开启网关）`
        );
      } else if (pointsToLocalPort && !tokenMatches) {
        mismatchReasons.push(
          `Antigravity 真实配置指向了本软件代理（${expectedUrl}），但本地访问令牌不匹配，请重新应用方案以同步令牌`
        );
      } else if (mode === 'external-gateway') {
        mismatchReasons.push(
          `Antigravity 当前正在走外部代理 ${gatewayUrl || '未知地址'}，而不是 Antigravity++ 的本地代理 ${expectedUrl}`
        );
      }

      const enabledModels = activeProfile.models.filter((m) => m.enabled && m.modelId.trim());
      const expandedIds = expandProfileModelsForConfig(activeProfile).list.map((x) => String(x.modelId));
      const profileModelSet = new Set(expandedIds);
      const realModelSet = new Set(modelIds);

      const onlyInReal = [...realModelSet].filter((id) => !profileModelSet.has(id));
      const onlyInProfile = [...profileModelSet].filter((id) => !realModelSet.has(id));

      if (onlyInReal.length > 0 || onlyInProfile.length > 0) {
        const parts: string[] = [];
        if (onlyInReal.length > 0) {
          const sample = onlyInReal.slice(0, 3).join('、') + (onlyInReal.length > 3 ? ' 等' : '');
          parts.push(`真实配置多出 ${onlyInReal.length} 个（${sample}）`);
        }
        if (onlyInProfile.length > 0) {
          const sample = onlyInProfile.slice(0, 3).join('、') + (onlyInProfile.length > 3 ? ' 等' : '');
          parts.push(`当前方案多出 ${onlyInProfile.length} 个（${sample}）`);
        }
        mismatchReasons.push(
          `真实配置中的模型列表（${realModelSet.size} 个）与当前方案勾选的模型（${profileModelSet.size} 个）不一致：${parts.join('，')}`
        );
      }

      const expectedDefaultModelId = expandProfileModelsForConfig(activeProfile).defaultModelId;

      if (expectedDefaultModelId !== defaultModelId) {
        mismatchReasons.push(
          `真实默认模型（${defaultModelId || '未设置'}）与当前方案默认模型（${expectedDefaultModelId || '未设置'}）不一致`
        );
      }
    }

    return {
      configExists: true,
      configPath: this.configPath,
      mode,
      gatewayEnabled,
      gatewayUrl,
      wireProtocol,
      tokenMatches,
      defaultModelId,
      modelIds,
      aligned: mismatchReasons.length === 0,
      mismatchReasons,
    };
  }

  /**
   * 从真实 config.json 无损合并模型列表与默认模型到指定情景方案：
   * - 保留方案内已有模型的 relayId / upstreamModelId 分流绑定
   * - 真实配置中的模型全部启用并同步 maxTokens / maxOutputTokens / supportsImages
   * - 方案内其余模型保留分流绑定但置为未勾选，确保启用集合与真实配置一致
   */
  mergeModelsFromRealConfig(profile: Profile): Profile {
    if (profile.isBuiltinOfficial || profile.id === OFFICIAL_PROFILE_ID) {
      throw new Error('内置「官方原版」方案无需同步模型列表');
    }
    const preview = this.previewImport();
    if (!preview.configExists || preview.models.length === 0) {
      throw new Error('当前 Antigravity 配置文件中没有可同步的模型列表');
    }

    const existingMap = new Map<string, ProfileModel>();
    for (const m of profile.models) {
      existingMap.set(m.modelId, m);
    }

    const realIds = new Set<string>();
    const merged: ProfileModel[] = [];
    const baseEntries = new Map<string, { levels: ThinkingLevel[]; sample: typeof preview.models[number] }>();
    for (const realModel of preview.models) {
      const parsed = parseThinkingVariantModelId(realModel.modelId);
      if (parsed && (getModelThinkingSpec(parsed.baseModelId).known || preview.models.some((x) => x.modelId === parsed.baseModelId))) {
        const current = baseEntries.get(parsed.baseModelId) || { levels: [], sample: realModel };
        if (!current.levels.includes(parsed.level)) current.levels.push(parsed.level);
        baseEntries.set(parsed.baseModelId, current);
      } else if (!baseEntries.has(realModel.modelId)) {
        baseEntries.set(realModel.modelId, { levels: [], sample: realModel });
      }
    }

    for (const [baseId, entry] of baseEntries) {
      const prev = existingMap.get(baseId);
      realIds.add(baseId);
      merged.push({
        modelId: baseId,
        enabled: true,
        relayId: prev ? prev.relayId : profile.defaultRelayId,
        upstreamModelId: prev?.upstreamModelId,
        maxTokens: entry.sample.maxTokens ?? prev?.maxTokens ?? 1048576,
        maxOutputTokens: entry.sample.maxOutputTokens ?? prev?.maxOutputTokens ?? 65536,
        supportsImages: entry.sample.supportsImages ?? prev?.supportsImages ?? true,
        ...(entry.levels.length ? { exposeThinkingLevels: THINKING_LEVELS.filter((l) => entry.levels.includes(l)) } : {}),
        ...(prev?.thinkingLevel ? { thinkingLevel: prev.thinkingLevel } : {}),
      });
    }

    /* retain disabled profile rows below */

    for (const prev of profile.models) {
      if (!realIds.has(prev.modelId)) {
        merged.push({ ...prev, enabled: false });
      }
    }

    const defaultModelId =
      preview.defaultModelId && realIds.has(preview.defaultModelId)
        ? preview.defaultModelId
        : merged[0]?.modelId;

    return {
      ...profile,
      defaultModelId,
      models: merged,
    };
  }
}

/**
 * 保存情景方案，并在修改的是「当前已激活自定义方案」且开启同步时自动无损写回 Antigravity config.json。
 */
export function upsertProfileWithOptionalSync(
  store: AppStore,
  configManager: AntigravityConfigManager,
  profileInput: Omit<Profile, 'id'> & { id?: string },
  options?: { syncToRealConfig?: boolean }
): { profile: Profile; syncedToReal: boolean; backup: ConfigBackupItem | null } {
  const data = store.getData();
  const isEditingActiveCustom =
    Boolean(profileInput.id) &&
    profileInput.id === data.activeProfileId &&
    !profileInput.isBuiltinOfficial &&
    profileInput.id !== OFFICIAL_PROFILE_ID;
  const shouldSync = Boolean(options?.syncToRealConfig) && isEditingActiveCustom;

  if (shouldSync) {
    const enabledCount = profileInput.models.filter((m) => m.enabled && m.modelId.trim()).length;
    if (enabledCount === 0) {
      throw new Error('当前方案至少需要勾选 1 个模型，才能同步写入 Antigravity 配置');
    }
  }

  const profile = store.upsertProfile(profileInput);
  if (!shouldSync) {
    return { profile, syncedToReal: false, backup: null };
  }

  const { backup } = configManager.applyProfile(profile, {
    proxyPort: data.settings.proxyPort,
    localToken: data.localToken,
  });
  return { profile, syncedToReal: true, backup };
}

/** 若需要打开目录且目录不存在，先自动递归创建 */
export function ensureDirectoryForOpen(targetPath: string, ensureDir?: boolean): boolean {
  if (!targetPath) return false;
  if (ensureDir && !fs.existsSync(targetPath)) {
    fs.mkdirSync(targetPath, { recursive: true });
  }
  return fs.existsSync(targetPath);
}
