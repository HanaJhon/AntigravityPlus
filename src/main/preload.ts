import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppSettings,
  AppSnapshot,
  ConfigBackupItem,
  ImageGenConfig,
  ImageTestResult,
  ImportPreview,
  LogQueryFilter,
  McpImageStatus,
  Profile,
  ProxyStatus,
  Relay,
  RelayProtocol,
  RelayTestResult,
  RequestLogEntry,
  SubagentRoutingConfig,
  UsageSummary,
} from '../shared/types';

export interface AntigravityApi {
  getSnapshot: () => Promise<AppSnapshot>;
  // 中转站
  upsertRelay: (relay: Omit<Relay, 'id'> & { id?: string }) => Promise<Relay>;
  deleteRelay: (relayId: string) => Promise<void>;
  fetchRelayModels: (relayId: string) => Promise<{ ok: boolean; latencyMs: number; models: string[]; message: string }>;
  testRelay: (
    relayId: string,
    options?: { includeToolCall?: boolean; testModel?: string }
  ) => Promise<RelayTestResult>;
  // 情景方案与配置
  upsertProfile: (
    profile: Omit<Profile, 'id'> & { id?: string },
    options?: { syncToRealConfig?: boolean }
  ) => Promise<{ profile: Profile; syncedToReal: boolean; backup: ConfigBackupItem | null; snapshot: AppSnapshot }>;
  deleteProfile: (profileId: string) => Promise<void>;
  applyProfile: (profileId: string) => Promise<{ backup: ConfigBackupItem | null; snapshot: AppSnapshot }>;
  syncModelsFromReal: (profileId: string) => Promise<{ profile: Profile; snapshot: AppSnapshot }>;
  listBackups: () => Promise<ConfigBackupItem[]>;
  restoreBackup: (filename: string) => Promise<{ snapshot: AppSnapshot }>;
  previewImport: () => Promise<Omit<ImportPreview, 'rawApiKey'>>;
  executeImport: (params: {
    relayName: string;
    protocol: RelayProtocol;
    upstreamBaseUrl: string;
    apiKey?: string;
    profileName: string;
    applyNow?: boolean;
  }) => Promise<{ snapshot: AppSnapshot; relay: Relay; profile: Profile }>;
  // 代理控制
  startProxy: () => Promise<ProxyStatus>;
  stopProxy: () => Promise<ProxyStatus>;
  restartProxy: () => Promise<ProxyStatus>;
  // 日志与用量
  getLogs: (filter?: LogQueryFilter) => Promise<RequestLogEntry[]>;
  getUsageSummary: () => Promise<UsageSummary>;
  clearLogs: () => Promise<void>;
  // 生图设置与内置 MCP 生图工具
  updateImageGen: (patch: Partial<ImageGenConfig>) => Promise<AppSnapshot>;
  browseImageSaveDir: () => Promise<string | null>;
  resetImageSaveDir: () => Promise<AppSnapshot>;
  testImageGen: (params: {
    target: 'native' | 'mcp';
    prompt: string;
    size?: string;
    aspectRatio?: string;
    draftConfig?: ImageGenConfig;
  }) => Promise<ImageTestResult>;
  getMcpImageStatus: () => Promise<McpImageStatus>;
  installMcpImage: () => Promise<{ backup: ConfigBackupItem | null; status: McpImageStatus; snapshot: AppSnapshot }>;
  uninstallMcpImage: () => Promise<{ backup: ConfigBackupItem | null; status: McpImageStatus; snapshot: AppSnapshot }>;
  // 子智能体独立路由
  saveSubagentRouting: (config: SubagentRoutingConfig) => Promise<AppSnapshot>;
  // 设置与启动器
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSnapshot>;
  launchAntigravity: () => Promise<void>;
  restartAntigravity: () => Promise<void>;
  browseAntigravityExe: () => Promise<string | null>;
  openPathInExplorer: (targetPath: string, ensureDir?: boolean) => Promise<void>;
}

const api: AntigravityApi = {
  getSnapshot: () => ipcRenderer.invoke('app:getSnapshot'),
  upsertRelay: (relay) => ipcRenderer.invoke('relay:upsert', relay),
  deleteRelay: (relayId) => ipcRenderer.invoke('relay:delete', relayId),
  fetchRelayModels: (relayId) => ipcRenderer.invoke('relay:fetchModels', relayId),
  testRelay: (relayId, options) => ipcRenderer.invoke('relay:test', relayId, options),
  upsertProfile: (profile, options) => ipcRenderer.invoke('profile:upsert', profile, options),
  deleteProfile: (profileId) => ipcRenderer.invoke('profile:delete', profileId),
  applyProfile: (profileId) => ipcRenderer.invoke('profile:apply', profileId),
  syncModelsFromReal: (profileId) => ipcRenderer.invoke('config:syncModelsFromReal', profileId),
  listBackups: () => ipcRenderer.invoke('config:listBackups'),
  restoreBackup: (filename) => ipcRenderer.invoke('config:restoreBackup', filename),
  previewImport: () => ipcRenderer.invoke('config:previewImport'),
  executeImport: (params) => ipcRenderer.invoke('config:executeImport', params),
  startProxy: () => ipcRenderer.invoke('proxy:start'),
  stopProxy: () => ipcRenderer.invoke('proxy:stop'),
  restartProxy: () => ipcRenderer.invoke('proxy:restart'),
  getLogs: (filter) => ipcRenderer.invoke('logs:query', filter),
  getUsageSummary: () => ipcRenderer.invoke('logs:summary'),
  clearLogs: () => ipcRenderer.invoke('logs:clear'),
  updateImageGen: (patch) => ipcRenderer.invoke('imageGen:update', patch),
  browseImageSaveDir: () => ipcRenderer.invoke('imageGen:browseSaveDir'),
  resetImageSaveDir: () => ipcRenderer.invoke('imageGen:resetSaveDir'),
  testImageGen: (params) => ipcRenderer.invoke('imageGen:test', params),
  getMcpImageStatus: () => ipcRenderer.invoke('mcpImage:getStatus'),
  installMcpImage: () => ipcRenderer.invoke('mcpImage:install'),
  uninstallMcpImage: () => ipcRenderer.invoke('mcpImage:uninstall'),
  saveSubagentRouting: (config) => ipcRenderer.invoke('subagent:saveConfig', config),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  launchAntigravity: () => ipcRenderer.invoke('launcher:launch'),
  restartAntigravity: () => ipcRenderer.invoke('launcher:restart'),
  browseAntigravityExe: () => ipcRenderer.invoke('launcher:browseExe'),
  openPathInExplorer: (targetPath, ensureDir) => ipcRenderer.invoke('shell:openPath', targetPath, ensureDir),
};

contextBridge.exposeInMainWorld('antigravityApi', api);
