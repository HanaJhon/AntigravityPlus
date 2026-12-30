export type RelayProtocol = 'gemini' | 'openai' | 'claude';

export interface Relay {
  id: string;
  name: string;
  protocol: RelayProtocol;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  maskedApiKey?: string;
  hasApiKey?: boolean;
  note?: string;
  cachedModels?: string[];
  lastTestedAt?: number;
  lastTestOk?: boolean;
  lastTestSummary?: string;
}

export interface ProfileModel {
  modelId: string;
  enabled: boolean;
  relayId?: string;          // 不填则走方案的 defaultRelayId
  upstreamModelId?: string;  // 可选：发给中转站时映射成的模型名
  maxTokens?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  thinkingLevel?: import('./thinkingCatalog').ThinkingLevel;
  exposeThinkingLevels?: import('./thinkingCatalog').ThinkingLevel[];
}

export interface Profile {
  id: string;
  name: string;
  isBuiltinOfficial?: boolean;
  defaultRelayId?: string;
  defaultModelId?: string;
  models: ProfileModel[];
  description?: string;
}

export interface AppSettings {
  proxyPort: number;
  autoStartProxy: boolean;
  minimizeToTrayOnClose: boolean;
  antigravityExePath: string;
  theme: 'light' | 'dark';
}

export type SubagentRole = 'default' | 'self' | 'research' | 'browser';
export type SubagentBuiltinRole = 'self' | 'research' | 'browser';
export type RequestSource =
  | 'main'
  | 'subagent:default'
  | 'subagent:self'
  | 'subagent:research'
  | 'subagent:browser'
  | 'image';

export interface SubagentTargetConfig {
  enabled: boolean;
  relayId: string;
  model: string;
  thinkingLevel?: import('./thinkingCatalog').ThinkingLevel;
}

export interface SubagentRoutingConfig {
  enabled: boolean;
  defaultTarget: SubagentTargetConfig;
  roles: {
    self: SubagentTargetConfig;
    research: SubagentTargetConfig;
    browser: SubagentTargetConfig;
  };
}

export type ImageApiMode = 'auto' | 'gemini-native' | 'openai-images' | 'openai-chat';
export type ImageExtraParamType = 'string' | 'number' | 'boolean' | 'json';

export interface ImageExtraParam {
  id: string;
  key: string;
  type: ImageExtraParamType;
  value: string;
}

export interface ImageTargetConfig {
  enabled: boolean;
  relayId?: string;
  model: string;
  apiMode: ImageApiMode;
}

export interface ImageGenConfig {
  native: ImageTargetConfig;
  mcp: ImageTargetConfig & {
    followNative: boolean;
  };
  defaultSize: string;
  defaultAspectRatio: string;
  extraParams: ImageExtraParam[];
  convertUrlToBase64: boolean;
  saveDir: string;
  saveNativeToDisk?: boolean;
}

export interface McpImageStatus {
  installed: boolean;
  synced: boolean;
  mcpConfigPath: string;
  configExists: boolean;
  serverUrl: string;
  registeredUrl?: string;
  otherServers: string[];
  backupDir: string;
  message: string;
}

export interface GeneratedImageItem {
  mimeType: string;
  base64Data?: string;
  url?: string;
  savedPath?: string;
  revisedPrompt?: string;
}

export interface ImageTestResult {
  ok: boolean;
  model: string;
  relayName: string;
  apiMode: Exclude<ImageApiMode, 'auto'>;
  images: GeneratedImageItem[];
  text?: string;
  durationMs: number;
  aspectRatioRetried?: boolean;
  errorMessage?: string;
  thinkingLevel?: import('./thinkingCatalog').ThinkingLevel;
}

export interface AppData {
  version: number;
  localToken: string;
  activeProfileId: string;
  settings: AppSettings;
  imageGen: ImageGenConfig;
  subagentRouting: SubagentRoutingConfig;
  relays: Relay[];
  profiles: Profile[];
}

export interface ProxyStatus {
  running: boolean;
  port: number;
  listenUrl: string;
  error?: string;
  activeProfileId: string;
  activeProfileName: string;
}

export interface RequestLogEntry {
  id: string;
  timestamp: number;
  modelId: string;
  upstreamModelId: string;
  relayId: string;
  relayName: string;
  protocol: RelayProtocol;
  stream: boolean;
  statusCode: number;
  ok: boolean;
  retried: boolean;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  requestSource?: RequestSource;
  errorMessage?: string;
  thinkingLevel?: import('./thinkingCatalog').ThinkingLevel;
}

export interface UsageBucket {
  key: string;
  label: string;
  requests: number;
  successRequests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface UsageSummary {
  today: {
    requests: number;
    successRequests: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  total: {
    requests: number;
    successRequests: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  byRelayToday: UsageBucket[];
  byRelayTotal: UsageBucket[];
  byModelToday: UsageBucket[];
  byModelTotal: UsageBucket[];
}

export interface ConfigBackupItem {
  filename: string;
  fullPath: string;
  createdAt: number;
  sizeBytes: number;
}

export interface ImportPreview {
  configExists: boolean;
  configPath: string;
  gatewayEnabled: boolean;
  gatewayUrl: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  rawApiKey: string; // 仅在主进程内使用，前端显示用 maskedApiKey
  wireProtocol: string;
  isLoopback: boolean;
  loopbackWarning?: string;
  defaultModelId?: string;
  models: Array<{
    modelId: string;
    maxTokens?: number;
    maxOutputTokens?: number;
    supportsImages?: boolean;
  }>;
}

export interface RelayTestResult {
  ok: boolean;
  latencyMs: number;
  modelCount: number;
  models: string[];
  modelListOk: boolean;
  modelListMessage: string;
  toolCallChecked: boolean;
  toolCallOk?: boolean;
  toolCallMessage?: string;
  summary: string;
}

export interface LogQueryFilter {
  relayId?: string;
  modelId?: string;
  status?: 'all' | 'ok' | 'error';
  requestSource?: 'all' | 'main' | 'subagent' | 'image';
  sinceMs?: number;
  limit?: number;
}

export type RealConfigMode = 'official' | 'managed-proxy' | 'external-gateway';

export interface RealAntigravityConfigStatus {
  configExists: boolean;
  configPath: string;
  mode: RealConfigMode;
  gatewayEnabled: boolean;
  gatewayUrl: string;
  wireProtocol: string;
  tokenMatches: boolean;
  defaultModelId: string;
  modelIds: string[];
  aligned: boolean;
  mismatchReasons: string[];
}

export interface AppSnapshot {
  data: AppData;
  proxyStatus: ProxyStatus;
  configPath: string;
  backupDir: string;
  dataDir: string;
  antigravityExists: boolean;
  defaultImageSaveDir: string;
  mcpImageStatus: McpImageStatus;
  realConfig: RealAntigravityConfigStatus;
}

export const OFFICIAL_PROFILE_ID = 'builtin-official';
export const DEFAULT_PROXY_PORT = 17778;
