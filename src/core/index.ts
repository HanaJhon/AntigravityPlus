import { AppStore } from './store';
import { LogStore } from './logStore';
import { LocalProxyServer } from './proxy/server';
import { AntigravityConfigManager, getDefaultAntigravityConfigPath } from './configManager';
import { AntigravityMcpConfigManager, getDefaultAntigravityMcpConfigPath } from './mcpConfigManager';
import path from 'node:path';
import os from 'node:os';

const dataDir = path.join(os.homedir(), '.antigravity-plus');
const backupDir = path.join(dataDir, 'backups');
const store = new AppStore(dataDir);
const logStore = new LogStore(dataDir);
const configManager = new AntigravityConfigManager(getDefaultAntigravityConfigPath(), backupDir);
const mcpConfigManager = new AntigravityMcpConfigManager(getDefaultAntigravityMcpConfigPath(), backupDir);
const proxyServer = new LocalProxyServer(store, logStore);

export const core = {
  store,
  logStore,
  configManager,
  mcpConfigManager,
  proxyServer,
};
