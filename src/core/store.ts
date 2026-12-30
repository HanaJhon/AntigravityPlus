import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AppData,
  AppSettings,
  DEFAULT_PROXY_PORT,
  ImageApiMode,
  ImageExtraParam,
  ImageGenConfig,
  OFFICIAL_PROFILE_ID,
  Profile,
  Relay,
  SubagentRoutingConfig,
  SubagentTargetConfig,
} from '../shared/types';
import { normalizeBaseUrl } from '../shared/redact';
import { THINKING_LEVELS, ThinkingLevel } from '../shared/thinkingCatalog';
const cleanThinking = (v: unknown): ThinkingLevel | undefined => typeof v === 'string' && THINKING_LEVELS.includes(v as ThinkingLevel) ? v as ThinkingLevel : undefined;
const cleanLevels = (v: unknown): ThinkingLevel[] | undefined => { if (!Array.isArray(v)) return undefined; const out = THINKING_LEVELS.filter(x => v.includes(x)); return out.length ? out : undefined; };

export function getDefaultAntigravityExePath(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe');
}

export function getDefaultImageSaveDir(): string {
  return path.join(os.homedir(), 'Pictures', 'AntigravityImages');
}

const VALID_API_MODES = new Set<ImageApiMode>(['auto', 'gemini-native', 'openai-images', 'openai-chat']);
const VALID_PARAM_TYPES = new Set(['string', 'number', 'boolean', 'json']);

export function createDefaultImageGenConfig(): ImageGenConfig {
  return {
    native: {
      enabled: false,
      relayId: undefined,
      model: '',
      apiMode: 'auto',
    },
    mcp: {
      enabled: true,
      followNative: true,
      relayId: undefined,
      model: '',
      apiMode: 'auto',
    },
    defaultSize: 'auto',
    defaultAspectRatio: '',
    extraParams: [],
    convertUrlToBase64: true,
    saveDir: getDefaultImageSaveDir(),
    saveNativeToDisk: false,
  };
}

function normalizeImageGenConfig(raw?: Partial<ImageGenConfig> | null): ImageGenConfig {
  const defaults = createDefaultImageGenConfig();
  if (!raw || typeof raw !== 'object') return defaults;

  const rawNative = raw.native && typeof raw.native === 'object' ? raw.native : undefined;
  const rawMcp = raw.mcp && typeof raw.mcp === 'object' ? raw.mcp : undefined;

  const extraParams: ImageExtraParam[] = Array.isArray(raw.extraParams)
    ? raw.extraParams
        .filter((p): p is ImageExtraParam => !!p && typeof p === 'object')
        .map((p, idx) => ({
          id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `param_${idx}_${Date.now()}`,
          key: typeof p.key === 'string' ? p.key : '',
          type: VALID_PARAM_TYPES.has(p.type) ? p.type : 'string',
          value: p.value !== undefined && p.value !== null ? String(p.value) : '',
        }))
    : [];

  return {
    native: {
      enabled: typeof rawNative?.enabled === 'boolean' ? rawNative.enabled : defaults.native.enabled,
      relayId: typeof rawNative?.relayId === 'string' && rawNative.relayId.trim() ? rawNative.relayId.trim() : undefined,
      model: typeof rawNative?.model === 'string' ? rawNative.model.trim() : '',
      apiMode: rawNative?.apiMode && VALID_API_MODES.has(rawNative.apiMode) ? rawNative.apiMode : 'auto',
    },
    mcp: {
      enabled: typeof rawMcp?.enabled === 'boolean' ? rawMcp.enabled : defaults.mcp.enabled,
      followNative: typeof rawMcp?.followNative === 'boolean' ? rawMcp.followNative : defaults.mcp.followNative,
      relayId: typeof rawMcp?.relayId === 'string' && rawMcp.relayId.trim() ? rawMcp.relayId.trim() : undefined,
      model: typeof rawMcp?.model === 'string' ? rawMcp.model.trim() : '',
      apiMode: rawMcp?.apiMode && VALID_API_MODES.has(rawMcp.apiMode) ? rawMcp.apiMode : 'auto',
    },
    defaultSize: typeof raw.defaultSize === 'string' && raw.defaultSize.trim() ? raw.defaultSize.trim() : 'auto',
    defaultAspectRatio: typeof raw.defaultAspectRatio === 'string' ? raw.defaultAspectRatio.trim() : '',
    extraParams,
    convertUrlToBase64: typeof raw.convertUrlToBase64 === 'boolean' ? raw.convertUrlToBase64 : true,
    saveDir: typeof raw.saveDir === 'string' && raw.saveDir.trim() ? raw.saveDir.trim() : defaults.saveDir,
    saveNativeToDisk: typeof raw.saveNativeToDisk === 'boolean' ? raw.saveNativeToDisk : false,
  };
}

export function createDefaultSubagentTarget(): SubagentTargetConfig {
  return {
    enabled: false,
    relayId: '',
    model: '',
  };
}

export function createDefaultSubagentRouting(): SubagentRoutingConfig {
  return {
    enabled: false,
    defaultTarget: createDefaultSubagentTarget(),
    roles: {
      self: createDefaultSubagentTarget(),
      research: createDefaultSubagentTarget(),
      browser: createDefaultSubagentTarget(),
    },
  };
}

function normalizeSubagentTarget(raw?: Partial<SubagentTargetConfig> | null): SubagentTargetConfig {
  if (!raw || typeof raw !== 'object') return createDefaultSubagentTarget();
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : false,
    relayId: typeof raw.relayId === 'string' ? raw.relayId.trim() : '',
    model: typeof raw.model === 'string' ? raw.model.trim() : '',
    thinkingLevel: cleanThinking(raw.thinkingLevel),
  };
}

export function normalizeSubagentRoutingConfig(
  raw?: Partial<SubagentRoutingConfig> | null
): SubagentRoutingConfig {
  const defaults = createDefaultSubagentRouting();
  if (!raw || typeof raw !== 'object') return defaults;
  const rawRoles = raw.roles && typeof raw.roles === 'object' ? raw.roles : undefined;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : false,
    defaultTarget: normalizeSubagentTarget(raw.defaultTarget),
    roles: {
      self: normalizeSubagentTarget(rawRoles?.self),
      research: normalizeSubagentTarget(rawRoles?.research),
      browser: normalizeSubagentTarget(rawRoles?.browser),
    },
  };
}

export function createBuiltinOfficialProfile(): Profile {
  return {
    id: OFFICIAL_PROFILE_ID,
    name: '官方原版',
    isBuiltinOfficial: true,
    models: [],
    description: '关闭本地中转网关，恢复 Antigravity 官方直连模式',
  };
}

export function createDefaultAppData(): AppData {
  return {
    version: 1,
    localToken: `agp_${crypto.randomBytes(24).toString('hex')}`,
    activeProfileId: OFFICIAL_PROFILE_ID,
    settings: {
      proxyPort: DEFAULT_PROXY_PORT,
      autoStartProxy: true,
      minimizeToTrayOnClose: true,
      antigravityExePath: getDefaultAntigravityExePath(),
      theme: 'light',
    },
    imageGen: createDefaultImageGenConfig(),
    subagentRouting: createDefaultSubagentRouting(),
    relays: [],
    profiles: [createBuiltinOfficialProfile()],
  };
}

/** 原子写入 UTF-8 文件（写临时文件再 rename，避免异常断电损坏配置） */
export function atomicWriteFileSync(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* preserve the rename error */ }
    throw err;
  }
}

export class AppStore {
  readonly filePath: string;
  private data: AppData;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'app-data.json');
    this.data = this.load();
  }

  private load(): AppData {
    const defaults = createDefaultAppData();
    if (!fs.existsSync(this.filePath)) {
      atomicWriteFileSync(this.filePath, JSON.stringify(defaults, null, 2));
      return defaults;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as Partial<AppData>;
      const merged: AppData = {
        version: 1,
        localToken: typeof raw.localToken === 'string' && raw.localToken.length >= 16
          ? raw.localToken
          : defaults.localToken,
        activeProfileId: typeof raw.activeProfileId === 'string' ? raw.activeProfileId : OFFICIAL_PROFILE_ID,
        settings: {
          ...defaults.settings,
          ...(raw.settings || {}),
        },
        imageGen: normalizeImageGenConfig(raw.imageGen),
        subagentRouting: normalizeSubagentRoutingConfig(raw.subagentRouting),
        relays: Array.isArray(raw.relays) ? raw.relays : [],
        profiles: Array.isArray(raw.profiles) ? raw.profiles.filter((p): p is Profile => !!p && typeof p === 'object').map((p) => ({ ...p, models: Array.isArray(p.models) ? p.models.map((m) => ({ ...m, thinkingLevel: cleanThinking(m.thinkingLevel), exposeThinkingLevels: cleanLevels(m.exposeThinkingLevels) })) : [] })) : [],
      };
      // 确保内置官方原版始终存在且位于首位
      const hasOfficial = merged.profiles.some((p) => p.id === OFFICIAL_PROFILE_ID);
      if (!hasOfficial) {
        merged.profiles.unshift(createBuiltinOfficialProfile());
      } else {
        merged.profiles = merged.profiles.map((p) =>
          p.id === OFFICIAL_PROFILE_ID ? { ...p, isBuiltinOfficial: true } : p
        );
      }
      if (!merged.profiles.some((p) => p.id === merged.activeProfileId)) {
        merged.activeProfileId = OFFICIAL_PROFILE_ID;
      }
      return merged;
    } catch {
      // 配置文件损坏时备份原文件并重建默认配置
      try {
        fs.copyFileSync(this.filePath, `${this.filePath}.corrupted.${Date.now()}`);
      } catch {
        // ignore backup failure
      }
      atomicWriteFileSync(this.filePath, JSON.stringify(defaults, null, 2));
      return defaults;
    }
  }

  getData(): AppData {
    return structuredClone(this.data);
  }

  save(): void {
    atomicWriteFileSync(this.filePath, JSON.stringify(this.data, null, 2));
  }

  getActiveProfile(): Profile {
    return (
      this.data.profiles.find((p) => p.id === this.data.activeProfileId) ||
      this.data.profiles[0] ||
      createBuiltinOfficialProfile()
    );
  }

  getKnownSecrets(): string[] {
    const secrets = this.data.relays.map((r) => r.apiKey).filter(Boolean);
    if (this.data.localToken) secrets.push(this.data.localToken);
    return secrets;
  }

  upsertRelay(input: Omit<Relay, 'id'> & { id?: string }): Relay {
    const cleanUrl = normalizeBaseUrl(input.baseUrl);
    if (!input.name.trim()) throw new Error('请填写中转站名称');
    if (!/^https?:\/\//i.test(cleanUrl)) throw new Error('中转站地址必须以 https:// 或 http:// 开头');

    const id = input.id || `relay_${crypto.randomUUID().slice(0, 8)}`;
    const existing = this.data.relays.find((r) => r.id === id);
    const submittedApiKey = input.apiKey.trim();
    const next: Relay = {
      ...input,
      id,
      name: input.name.trim(),
      baseUrl: cleanUrl,
      apiKey: submittedApiKey || existing?.apiKey || '',
    };
    const idx = this.data.relays.findIndex((r) => r.id === id);
    if (idx >= 0) {
      this.data.relays[idx] = { ...this.data.relays[idx], ...next };
    } else {
      this.data.relays.push(next);
    }
    this.save();
    return structuredClone(next);
  }

  deleteRelay(relayId: string): void {
    this.data.relays = this.data.relays.filter((r) => r.id !== relayId);
    // 清理情景方案对该中转站的悬空引用
    for (const profile of this.data.profiles) {
      if (profile.defaultRelayId === relayId) {
        profile.defaultRelayId = undefined;
      }
      for (const m of profile.models) {
        if (m.relayId === relayId) {
          m.relayId = undefined;
        }
      }
    }
    if (this.data.imageGen.native.relayId === relayId) {
      this.data.imageGen.native.relayId = undefined;
    }
    if (this.data.imageGen.mcp.relayId === relayId) {
      this.data.imageGen.mcp.relayId = undefined;
    }
    const subTargets = [
      this.data.subagentRouting.defaultTarget,
      this.data.subagentRouting.roles.self,
      this.data.subagentRouting.roles.research,
      this.data.subagentRouting.roles.browser,
    ];
    for (const t of subTargets) {
      if (t.relayId === relayId) {
        t.relayId = '';
      }
    }
    this.save();
  }

  upsertProfile(input: Omit<Profile, 'id'> & { id?: string }): Profile {
    if (!input.name.trim()) throw new Error('请填写方案名称');
    if (input.id === OFFICIAL_PROFILE_ID) {
      throw new Error('内置「官方原版」方案不可修改');
    }
    const id = input.id || `profile_${crypto.randomUUID().slice(0, 8)}`;
    const next: Profile = {
      ...input,
      id,
      name: input.name.trim(),
      isBuiltinOfficial: false,
      models: Array.isArray(input.models) ? input.models : [],
    };
    const idx = this.data.profiles.findIndex((p) => p.id === id);
    if (idx >= 0) {
      this.data.profiles[idx] = next;
    } else {
      this.data.profiles.push(next);
    }
    this.save();
    return structuredClone(next);
  }

  deleteProfile(profileId: string): void {
    if (profileId === OFFICIAL_PROFILE_ID) {
      throw new Error('内置「官方原版」方案不能删除');
    }
    this.data.profiles = this.data.profiles.filter((p) => p.id !== profileId);
    if (this.data.activeProfileId === profileId) {
      this.data.activeProfileId = OFFICIAL_PROFILE_ID;
    }
    this.save();
  }

  setActiveProfileId(profileId: string): Profile {
    const found = this.data.profiles.find((p) => p.id === profileId);
    if (!found) throw new Error('找不到指定的情景方案');
    this.data.activeProfileId = profileId;
    this.save();
    return structuredClone(found);
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const nextPort = patch.proxyPort !== undefined ? Number(patch.proxyPort) : this.data.settings.proxyPort;
    if (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535) {
      throw new Error('代理端口必须是 1024 到 65535 之间的整数');
    }
    this.data.settings = {
      ...this.data.settings,
      ...patch,
      proxyPort: nextPort,
    };
    this.save();
    return structuredClone(this.data.settings);
  }

  getImageGen(): ImageGenConfig {
    return structuredClone(this.data.imageGen);
  }

  updateImageGen(patch: Partial<ImageGenConfig>): ImageGenConfig {
    const merged: Partial<ImageGenConfig> = {
      ...this.data.imageGen,
      ...patch,
      native: {
        ...this.data.imageGen.native,
        ...(patch.native || {}),
      },
      mcp: {
        ...this.data.imageGen.mcp,
        ...(patch.mcp || {}),
      },
    };
    this.data.imageGen = normalizeImageGenConfig(merged);
    this.save();
    return structuredClone(this.data.imageGen);
  }

  getSubagentRouting(): SubagentRoutingConfig {
    return structuredClone(this.data.subagentRouting);
  }

  setSubagentRouting(cfg: Partial<SubagentRoutingConfig>): SubagentRoutingConfig {
    const normalized = normalizeSubagentRoutingConfig(cfg);
    // 校验已启用的目标：若开启且指定了 relayId，检查中转站存在性
    const targets: Array<{ label: string; target: SubagentTargetConfig }> = [
      { label: '默认子智能体', target: normalized.defaultTarget },
      { label: '通用 / 执行子智能体', target: normalized.roles.self },
      { label: '调研子智能体', target: normalized.roles.research },
      { label: '浏览器子智能体', target: normalized.roles.browser },
    ];
    for (const { label, target } of targets) {
      if (target.enabled) {
        if (!target.relayId) {
          throw new Error(`已启用「${label}」独立路由，请选择对应的中转站`);
        }
        if (!target.model) {
          throw new Error(`已启用「${label}」独立路由，请填写或选择对应的模型名`);
        }
        const relay = this.data.relays.find((r) => r.id === target.relayId);
        if (!relay) {
          throw new Error(`为「${label}」选择的中转站不存在，请重新选择`);
        }
      }
    }
    this.data.subagentRouting = normalized;
    this.save();
    return structuredClone(this.data.subagentRouting);
  }
}
