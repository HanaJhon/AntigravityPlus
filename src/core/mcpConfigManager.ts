import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigBackupItem, McpImageStatus } from '../shared/types';
import { atomicWriteFileSync } from './store';
import { formatTimestampForFilename } from './formatTimestamp';

export const MCP_IMAGE_SERVER_NAME = 'antigravity-plus-image';

export function getDefaultAntigravityMcpConfigPath(): string {
  if (process.env.ANTIGRAVITY_MCP_CONFIG_PATH) {
    return process.env.ANTIGRAVITY_MCP_CONFIG_PATH;
  }
  return path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
}

export class AntigravityMcpConfigManager {
  readonly mcpConfigPath: string;
  readonly backupDir: string;

  constructor(mcpConfigPath: string, backupDir: string) {
    this.mcpConfigPath = mcpConfigPath;
    this.backupDir = backupDir;
    fs.mkdirSync(this.backupDir, { recursive: true });
  }

  readRawConfig(): Record<string, unknown> {
    if (!fs.existsSync(this.mcpConfigPath)) {
      return {};
    }
    const text = fs.readFileSync(this.mcpConfigPath, 'utf-8');
    if (!text.trim()) return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Antigravity MCP 配置文件格式异常（顶层不是 JSON 对象）');
    }
    return parsed as Record<string, unknown>;
  }

  createBackup(reason = 'mcp'): ConfigBackupItem | null {
    if (!fs.existsSync(this.mcpConfigPath)) {
      return null;
    }
    fs.mkdirSync(this.backupDir, { recursive: true });
    const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'mcp';
    const filename = `mcp-config-${formatTimestampForFilename()}-${safeReason}.json`;
    const fullPath = path.join(this.backupDir, filename);
    const content = fs.readFileSync(this.mcpConfigPath, 'utf-8');
    atomicWriteFileSync(fullPath, content);
    const stat = fs.statSync(fullPath);
    return {
      filename,
      fullPath,
      createdAt: stat.mtimeMs,
      sizeBytes: stat.size,
    };
  }

  buildServerUrl(proxyPort: number): string {
    return `http://127.0.0.1:${proxyPort}/mcp/image`;
  }

  getStatus(options: { proxyPort: number; localToken: string }): McpImageStatus {
    const serverUrl = this.buildServerUrl(options.proxyPort);
    const configExists = fs.existsSync(this.mcpConfigPath);

    if (!configExists) {
      return {
        installed: false,
        synced: false,
        mcpConfigPath: this.mcpConfigPath,
        configExists: false,
        serverUrl,
        otherServers: [],
        backupDir: this.backupDir,
        message: '尚未接入 Antigravity（点击「一键接入」将自动创建配置）',
      };
    }

    try {
      const raw = this.readRawConfig();
      const serversObj =
        raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)
          ? (raw.mcpServers as Record<string, unknown>)
          : {};
      const otherServers = Object.keys(serversObj).filter((k) => k !== MCP_IMAGE_SERVER_NAME);
      const entry = serversObj[MCP_IMAGE_SERVER_NAME];

      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return {
          installed: false,
          synced: false,
          mcpConfigPath: this.mcpConfigPath,
          configExists: true,
          serverUrl,
          otherServers,
          backupDir: this.backupDir,
          message: '尚未接入 Antigravity（原有 MCP 服务不会被改动）',
        };
      }

      const rec = entry as Record<string, unknown>;
      const registeredUrl = typeof rec.serverUrl === 'string' ? rec.serverUrl : undefined;
      const headers =
        rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)
          ? (rec.headers as Record<string, unknown>)
          : {};
      const auth = typeof headers.Authorization === 'string' ? headers.Authorization : '';
      const synced = registeredUrl === serverUrl && auth === `Bearer ${options.localToken}`;

      return {
        installed: true,
        synced,
        mcpConfigPath: this.mcpConfigPath,
        configExists: true,
        serverUrl,
        registeredUrl,
        otherServers,
        backupDir: this.backupDir,
        message: synced
          ? `已接入 Antigravity（${serverUrl}）`
          : '已接入，但代理端口或访问令牌与当前设置不一致，请点击「重新同步」',
      };
    } catch (err) {
      return {
        installed: false,
        synced: false,
        mcpConfigPath: this.mcpConfigPath,
        configExists: true,
        serverUrl,
        otherServers: [],
        backupDir: this.backupDir,
        message: `读取 mcp_config.json 失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * 无损接入或更新内置 MCP 生图工具：
   * - 写入前强制生成带时间戳的备份
   * - 保留顶层所有字段与 mcpServers 下所有既有服务（例如 billion-context）
   * - 写入 Antigravity 官方 Streamable HTTP MCP 格式
   */
  install(options: { proxyPort: number; localToken: string }): {
    backup: ConfigBackupItem | null;
    status: McpImageStatus;
  } {
    const raw = this.readRawConfig();
    const backup = this.createBackup('install-image');

    const existingServers =
      raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)
        ? { ...(raw.mcpServers as Record<string, unknown>) }
        : {};

    existingServers[MCP_IMAGE_SERVER_NAME] = {
      serverUrl: this.buildServerUrl(options.proxyPort),
      headers: {
        Authorization: `Bearer ${options.localToken}`,
      },
      timeoutSeconds: 300,
      tools: {
        generate_image: {
          eager: true,
        },
      },
    };

    const nextConfig: Record<string, unknown> = {
      ...raw,
      mcpServers: existingServers,
    };

    atomicWriteFileSync(this.mcpConfigPath, JSON.stringify(nextConfig, null, 2));
    return {
      backup,
      status: this.getStatus(options),
    };
  }

  /**
   * 无损取消接入：
   * - 写入前强制备份
   * - 仅移除 antigravity-plus-image，完整保留用户其他 MCP 服务器
   */
  uninstall(options: { proxyPort: number; localToken: string }): {
    backup: ConfigBackupItem | null;
    status: McpImageStatus;
  } {
    if (!fs.existsSync(this.mcpConfigPath)) {
      return { backup: null, status: this.getStatus(options) };
    }

    const raw = this.readRawConfig();
    const backup = this.createBackup('uninstall-image');

    const existingServers =
      raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)
        ? { ...(raw.mcpServers as Record<string, unknown>) }
        : {};

    delete existingServers[MCP_IMAGE_SERVER_NAME];

    const nextConfig: Record<string, unknown> = {
      ...raw,
      mcpServers: existingServers,
    };

    atomicWriteFileSync(this.mcpConfigPath, JSON.stringify(nextConfig, null, 2));
    return {
      backup,
      status: this.getStatus(options),
    };
  }
}
