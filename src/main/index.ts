import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { AppStore, getDefaultImageSaveDir } from '../core/store';
import { LogStore } from '../core/logStore';
import {
  AntigravityConfigManager,
  ensureDirectoryForOpen,
  getDefaultAntigravityConfigPath,
  upsertProfileWithOptionalSync,
} from '../core/configManager';
import { AntigravityMcpConfigManager, getDefaultAntigravityMcpConfigPath } from '../core/mcpConfigManager';
import { LocalProxyServer } from '../core/proxy/server';
import { executeImageGeneration, parseExtraParams, resolveEffectiveTarget } from '../core/proxy/imageGen';
import { fetchRelayModels, testRelay } from '../core/relayTester';
import { friendlyErrorMessage } from '../shared/redact';
import { isAllowedOpenPath as isAllowedOpenPathHelper, sanitizeSnapshotData as sanitizeSnapshotDataHelper } from './securityHelpers';
import { checkAntigravityExists, launchAntigravityExe, restartAntigravityExe } from './launcher';
import type {
  AppSettings,
  AppSnapshot,
  ImageGenConfig,
  ImageTestResult,
  LogQueryFilter,
  Profile,
  Relay,
  RelayProtocol,
  SubagentRoutingConfig,
} from '../shared/types';

// 允许隔离冒烟测试通过环境变量覆盖数据目录，避免触碰真实用户数据
const customDataDir = process.env.ANTIGRAVITY_PLUS_DATA_DIR;
if (customDataDir) {
  fs.mkdirSync(customDataDir, { recursive: true });
  app.setPath('userData', customDataDir);
}

const isSmokeMode = process.env.ANTIGRAVITY_PLUS_SMOKE_TEST === '1';

// 单实例锁（测试模式除外）
const gotLock = isSmokeMode ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;

let store: AppStore;
let logStore: LogStore;
let configManager: AntigravityConfigManager;
let mcpConfigManager: AntigravityMcpConfigManager;
let proxyServer: LocalProxyServer;
let dataDir: string;
let backupDir: string;

function getIconPath(): string {
  const candidates = [
    path.join(process.resourcesPath || '', 'assets', 'icon.png'),
    path.join(__dirname, '../../assets/icon.png'),
    path.join(process.cwd(), 'assets/icon.png'),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return '';
}

function buildSnapshot(): AppSnapshot {
  const data = store.getData();
  const proxyStatus = proxyServer.getStatus();
  const activeProfile = store.getActiveProfile();
  return {
    data: sanitizeSnapshotDataHelper(data),
    proxyStatus,
    configPath: configManager.configPath,
    backupDir,
    dataDir,
    antigravityExists: checkAntigravityExists(data.settings.antigravityExePath),
    defaultImageSaveDir: getDefaultImageSaveDir(),
    mcpImageStatus: mcpConfigManager.getStatus({
      proxyPort: data.settings.proxyPort,
      localToken: data.localToken,
    }),
    realConfig: configManager.inspectRealConfig(activeProfile, {
      proxyPort: data.settings.proxyPort,
      localToken: data.localToken,
    }),
  };
}

function refreshTrayMenu(): void {
  if (!tray) return;
  const status = proxyServer.getStatus();
  const menu = Menu.buildFromTemplate([
    {
      label: '打开 Antigravity++ 主界面',
      click: () => showMainWindow(),
    },
    { type: 'separator' },
    {
      label: `当前方案：${status.activeProfileName}`,
      enabled: false,
    },
    {
      label: status.running ? `本地代理：运行中 (127.0.0.1:${status.port})` : '本地代理：已停止',
      enabled: false,
    },
    {
      label: status.running ? '停止本地代理' : '启动本地代理',
      click: async () => {
        try {
          if (proxyServer.getStatus().running) {
            await proxyServer.stop();
          } else {
            await proxyServer.start();
          }
          refreshTrayMenu();
        } catch {
          // 错误会在界面状态中展示
        }
      },
    },
    {
      label: '一键启动 Antigravity',
      click: async () => {
        try {
          if (!proxyServer.getStatus().running && !store.getActiveProfile().isBuiltinOfficial) {
            await proxyServer.start();
          }
          launchAntigravityExe(store.getData().settings.antigravityExePath);
          refreshTrayMenu();
        } catch (err) {
          dialog.showErrorBox('启动 Antigravity 失败', err instanceof Error ? err.message : String(err));
        }
      },
    },
    { type: 'separator' },
    {
      label: '彻底退出 Antigravity++',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setToolTip(`Antigravity++ (${status.running ? `代理运行中 :${status.port}` : '代理已停止'})`);
  tray.setContextMenu(menu);
}

function showMainWindow(): void {
  if (!mainWindow) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createMainWindow(): void {
  const iconPath = getIconPath();
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 740,
    minWidth: 920,
    minHeight: 620,
    title: 'Antigravity++',
    icon: iconPath || undefined,
    show: !isSmokeMode,
    backgroundColor: '#f8fafc',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  mainWindow.on('close', (e) => {
    if (!isQuitting && store.getData().settings.minimizeToTrayOnClose && !isSmokeMode) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(devUrl)) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = url.startsWith('file://') || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(url);
    if (!allowed) event.preventDefault();
  });

  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => console.log(`RENDERER_CONSOLE level=${level} ${sourceId}:${line} ${message}`));
  mainWindow.webContents.on('did-fail-load', (_event, code, description, validatedURL) => console.error(`RENDERER_LOAD_ERROR ${code} ${description} ${validatedURL}`));

  if (isSmokeMode) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        const snap = buildSnapshot();
        const title = await mainWindow?.webContents.executeJavaScript('document.title');
        const hasApi = await mainWindow?.webContents.executeJavaScript('typeof window.antigravityApi?.getSnapshot === "function"');
        const hasImageApi = await mainWindow?.webContents.executeJavaScript('typeof window.antigravityApi?.updateImageGen === "function"');
        const hasSubagentApi = await mainWindow?.webContents.executeJavaScript('typeof window.antigravityApi?.saveSubagentRouting === "function"');
        const smokeUi = await mainWindow?.webContents.executeJavaScript(`
          new Promise((resolve, reject) => setTimeout(() => {
            try {
              const rootText = (document.getElementById("root")?.innerText || "").trim();
              const hasRealConfigBanner = rootText.includes("未对齐") || rootText.includes("已对齐");
              const navBtns = Array.from(document.querySelectorAll("button.nav-item"));
              const logoImg = document.querySelector("img.brand-logo");
              const logoLoaded = Boolean(logoImg && logoImg.complete && logoImg.naturalWidth > 0);
            const imgBtn = navBtns.find((b) => (b.textContent || "").includes("生图设置"));
            const subBtn = navBtns.find((b) => (b.textContent || "").includes("子智能体"));
            const checkSubagent = (base) => {
              if (!subBtn) {
                resolve({ ...base, hasSubagentNav: false, subagentPageRendered: false });
                return;
              }
              subBtn.click();
              setTimeout(() => {
                const subText = (document.getElementById("root")?.innerText || "");
                const subagentPageRendered =
                  subText.includes("启用子智能体独立路由") &&
                  subText.includes("统一默认子智能体") &&
                  subText.includes("调研子智能体");
                resolve({ ...base, hasSubagentNav: true, subagentPageRendered });
              }, 250);
            };
            if (imgBtn) {
              imgBtn.click();
              setTimeout(() => {
                const nextText = (document.getElementById("root")?.innerText || "");
                const imagePageRendered = nextText.includes("生图设置") && nextText.includes("默认图片保存目录") && nextText.includes("图片链接转成图片数据");
                checkSubagent({ rootTextLen: rootText.length, hasRealConfigBanner, logoLoaded, hasImageGenNav: true, imagePageRendered });
              }, 250);
            } else {
              checkSubagent({ rootTextLen: rootText.length, hasRealConfigBanner, logoLoaded, hasImageGenNav: false, imagePageRendered: false });
            }
            } catch (error) { reject(error); }
          }, 500))
        `);
        console.log(
          JSON.stringify({
            smokeOk: true,
            title,
            hasApi,
            hasImageApi,
            hasSubagentApi,
            realConfigMode: snap.realConfig.mode,
            realConfigAligned: snap.realConfig.aligned,
            ...smokeUi,
          })
        );
      } catch (err) {
        console.error('SMOKE_ERROR', err);
        process.exitCode = 1;
      } finally {
        isQuitting = true;
        await proxyServer.stop().catch(() => {});
        app.quit();
      }
    });
  }
}

function createTray(): void {
  if (isSmokeMode) return;
  const iconPath = getIconPath();
  const img = iconPath ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 }) : nativeImage.createEmpty();
  tray = new Tray(img);
  tray.on('double-click', () => showMainWindow());
  refreshTrayMenu();
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:getSnapshot', () => buildSnapshot());

  ipcMain.handle('relay:upsert', (_e, relay: Omit<Relay, 'id'> & { id?: string }) => {
    if (!relay || typeof relay !== 'object' || typeof relay.name !== 'string' || relay.name.length > 200 || typeof relay.baseUrl !== 'string' || relay.baseUrl.length > 2048 || typeof relay.apiKey !== 'string') throw new Error('中转站参数无效');
    if (!['gemini', 'openai', 'claude'].includes(relay.protocol)) throw new Error('协议类型无效');
    return store.upsertRelay(relay);
  });

  ipcMain.handle('relay:delete', (_e, relayId: string) => {
    store.deleteRelay(relayId);
  });

  ipcMain.handle('relay:fetchModels', async (_e, relayId: string) => {
    if (typeof relayId !== 'string' || !relayId || relayId.length > 200) throw new Error('中转站 ID 无效');
    const relay = store.getData().relays.find((r) => r.id === relayId);
    if (!relay) throw new Error('找不到指定的中转站');
    const result = await fetchRelayModels(relay);
    if (result.ok) {
      store.upsertRelay({
        ...relay,
        cachedModels: result.models,
        lastTestedAt: Date.now(),
        lastTestOk: true,
        lastTestSummary: result.message,
      });
    }
    return result;
  });

  ipcMain.handle(
    'relay:test',
    async (_e, relayId: string, options?: { includeToolCall?: boolean; testModel?: string }) => {
      if (typeof relayId !== 'string' || !relayId || relayId.length > 200) throw new Error('中转站 ID 无效');
      const relay = store.getData().relays.find((r) => r.id === relayId);
      if (!relay) throw new Error('找不到指定的中转站');
      const result = await testRelay(relay, options);
      store.upsertRelay({
        ...relay,
        cachedModels: result.models.length > 0 ? result.models : relay.cachedModels,
        lastTestedAt: Date.now(),
        lastTestOk: result.ok,
        lastTestSummary: result.summary,
      });
      return result;
    }
  );

  ipcMain.handle(
    'profile:upsert',
    (_e, profile: Omit<Profile, 'id'> & { id?: string }, options?: { syncToRealConfig?: boolean }) => {
      const res = upsertProfileWithOptionalSync(store, configManager, profile, options);
      refreshTrayMenu();
      return {
        profile: res.profile,
        syncedToReal: res.syncedToReal,
        backup: res.backup,
        snapshot: buildSnapshot(),
      };
    }
  );

  ipcMain.handle('config:syncModelsFromReal', (_e, profileId: string) => {
    const target = store.getData().profiles.find((p) => p.id === profileId);
    if (!target) throw new Error('找不到指定的情景方案');
    const merged = configManager.mergeModelsFromRealConfig(target);
    const profile = store.upsertProfile(merged);
    refreshTrayMenu();
    return { profile, snapshot: buildSnapshot() };
  });

  ipcMain.handle('profile:delete', (_e, profileId: string) => {
    store.deleteProfile(profileId);
    refreshTrayMenu();
  });

  ipcMain.handle('profile:apply', async (_e, profileId: string) => {
    const profile = store.getData().profiles.find((p) => p.id === profileId);
    if (!profile) throw new Error('找不到指定的情景方案');
    const data = store.getData();
    const { backup } = configManager.applyProfile(profile, {
      proxyPort: data.settings.proxyPort,
      localToken: data.localToken,
    });
    store.setActiveProfileId(profileId);
    if (!profile.isBuiltinOfficial && !proxyServer.getStatus().running) {
      try {
        await proxyServer.start();
      } catch {
        // 端口冲突时状态对象里已有明确中文错误
      }
    }
    refreshTrayMenu();
    return { backup, snapshot: buildSnapshot() };
  });

  ipcMain.handle('config:listBackups', () => configManager.listBackups());

  ipcMain.handle('config:restoreBackup', (_e, filename: string) => {
    configManager.restoreBackup(filename);
    return { snapshot: buildSnapshot() };
  });

  ipcMain.handle('config:previewImport', () => {
    const preview = configManager.previewImport();
    const { rawApiKey: _omit, ...safePreview } = preview;
    return safePreview;
  });

  ipcMain.handle(
    'config:executeImport',
    async (
      _e,
      params: {
        relayName: string;
        protocol: RelayProtocol;
        upstreamBaseUrl: string;
        apiKey?: string;
        profileName: string;
        applyNow?: boolean;
      }
    ) => {
      const built = configManager.buildImportedEntities({ ...params, apiKey: params.apiKey?.trim() || configManager.previewImport().rawApiKey });
      const relay = store.upsertRelay(built.relayInput);
      const profile = store.upsertProfile({
        name: params.profileName.trim() || '导入的方案',
        defaultRelayId: relay.id,
        defaultModelId: built.defaultModelId,
        models: built.profileModels.map((m) => ({ ...m, relayId: relay.id })),
        description: '从现有 Antigravity 配置一键导入',
      });

      if (params.applyNow) {
        const data = store.getData();
        configManager.applyProfile(profile, {
          proxyPort: data.settings.proxyPort,
          localToken: data.localToken,
        });
        store.setActiveProfileId(profile.id);
        if (!proxyServer.getStatus().running) {
          await proxyServer.start().catch(() => {});
        }
      }
      refreshTrayMenu();
      return { snapshot: buildSnapshot(), relay, profile };
    }
  );

  ipcMain.handle('proxy:start', async () => {
    const st = await proxyServer.start();
    refreshTrayMenu();
    return st;
  });

  ipcMain.handle('proxy:stop', async () => {
    const st = await proxyServer.stop();
    refreshTrayMenu();
    return st;
  });

  ipcMain.handle('proxy:restart', async () => {
    const st = await proxyServer.restart();
    refreshTrayMenu();
    return st;
  });

  ipcMain.handle('logs:query', (_e, filter?: LogQueryFilter) => logStore.query(filter));
  ipcMain.handle('logs:summary', () => logStore.getSummary());
  ipcMain.handle('logs:clear', () => logStore.clear());

  ipcMain.handle('settings:update', async (_e, patch: Partial<AppSettings>) => {
    const prevPort = store.getData().settings.proxyPort;
    const next = store.updateSettings(patch);
    if (next.proxyPort !== prevPort) {
      if (proxyServer.getStatus().running) {
        await proxyServer.restart(next.proxyPort).catch(() => {});
      }
      const token = store.getData().localToken;
      const curMcp = mcpConfigManager.getStatus({ proxyPort: prevPort, localToken: token });
      if (curMcp.installed) {
        try {
          mcpConfigManager.install({ proxyPort: next.proxyPort, localToken: token });
        } catch {
          // 同步失败时界面状态徽章会提示用户点击「重新同步」
        }
      }
    }
    refreshTrayMenu();
    return buildSnapshot();
  });

  // 生图设置与内置 MCP 生图工具
  ipcMain.handle('imageGen:update', (_e, patch: Partial<ImageGenConfig>) => {
    if (patch.extraParams) {
      parseExtraParams(patch.extraParams);
    }
    store.updateImageGen(patch);
    return buildSnapshot();
  });

  ipcMain.handle('imageGen:browseSaveDir', async () => {
    const currentDir = store.getImageGen().saveDir;
    const res = await dialog.showOpenDialog({
      title: '选择默认图片保存目录',
      defaultPath: fs.existsSync(currentDir) ? currentDir : undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('imageGen:resetSaveDir', () => {
    store.updateImageGen({ saveDir: getDefaultImageSaveDir() });
    return buildSnapshot();
  });

  ipcMain.handle('subagent:saveConfig', (_e, config: SubagentRoutingConfig) => {
    store.setSubagentRouting(config);
    return buildSnapshot();
  });

  ipcMain.handle(
    'imageGen:test',
    async (
      _e,
      params: {
        target: 'native' | 'mcp';
        prompt: string;
        size?: string;
        aspectRatio?: string;
        draftConfig?: ImageGenConfig;
      }
    ): Promise<ImageTestResult> => {
      const data = store.getData();
      if (!params || !['native', 'mcp'].includes(params.target) || typeof params.prompt !== 'string' || params.prompt.length > 10000) throw new Error('生图测试参数无效');
      const effectiveConfig = params.draftConfig || data.imageGen;
      const knownSecrets = store.getKnownSecrets();
      try {
        parseExtraParams(effectiveConfig.extraParams || []);
        const { target, relay, model } = resolveEffectiveTarget(params.target, effectiveConfig, data.relays);
        return await executeImageGeneration({
          relay,
          model,
          apiMode: target.apiMode,
          prompt: params.prompt,
          size: params.size,
          aspectRatio: params.aspectRatio,
          saveToDisk: true,
          config: effectiveConfig,
          logStore,
          knownSecrets,
          requestModelLabel: `test:${model}`,
        });
      } catch (err) {
        return {
          ok: false,
          model: params.target === 'mcp' && !effectiveConfig.mcp.followNative
            ? effectiveConfig.mcp.model
            : effectiveConfig.native.model,
          relayName: '',
          apiMode: 'openai-images',
          images: [],
          durationMs: 0,
          errorMessage: friendlyErrorMessage(err, knownSecrets),
        };
      }
    }
  );

  ipcMain.handle('mcpImage:getStatus', () => {
    const data = store.getData();
    return mcpConfigManager.getStatus({
      proxyPort: data.settings.proxyPort,
      localToken: data.localToken,
    });
  });

  ipcMain.handle('mcpImage:install', async () => {
    const data = store.getData();
    const result = mcpConfigManager.install({
      proxyPort: data.settings.proxyPort,
      localToken: data.localToken,
    });
    if (!proxyServer.getStatus().running && !isSmokeMode) {
      await proxyServer.start().catch(() => {});
    }
    refreshTrayMenu();
    return { ...result, snapshot: buildSnapshot() };
  });

  ipcMain.handle('mcpImage:uninstall', () => {
    const data = store.getData();
    const result = mcpConfigManager.uninstall({
      proxyPort: data.settings.proxyPort,
      localToken: data.localToken,
    });
    return { ...result, snapshot: buildSnapshot() };
  });

  ipcMain.handle('launcher:launch', async () => {
    if (!proxyServer.getStatus().running && !store.getActiveProfile().isBuiltinOfficial) {
      await proxyServer.start();
    }
    launchAntigravityExe(store.getData().settings.antigravityExePath);
    refreshTrayMenu();
  });

  ipcMain.handle('launcher:restart', async () => {
    if (!proxyServer.getStatus().running && !store.getActiveProfile().isBuiltinOfficial) {
      await proxyServer.start();
    }
    await restartAntigravityExe(store.getData().settings.antigravityExePath);
    refreshTrayMenu();
  });

  ipcMain.handle('launcher:browseExe', async () => {
    const res = await dialog.showOpenDialog({
      title: '选择 Antigravity.exe',
      filters: [{ name: '可执行文件', extensions: ['exe'] }],
      properties: ['openFile'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('shell:openPath', async (_e, targetPath: string, ensureDir?: boolean) => {
    if (typeof targetPath !== 'string' || targetPath.length > 4096) throw new Error('路径参数无效');
    const current = store.getData();
    const allowed = [dataDir, backupDir, path.dirname(configManager.configPath), current.imageGen.saveDir];
    if (!isAllowedOpenPathHelper(targetPath, allowed, ensureDir === true)) throw new Error('安全拦截：不允许打开该路径');
    if (ensureDirectoryForOpen(targetPath, ensureDir)) {
      if (!isAllowedOpenPathHelper(targetPath, allowed)) throw new Error('安全拦截：创建后路径越界');
      await shell.openPath(targetPath);
    }
  });
}

app.on('second-instance', () => {
  showMainWindow();
});

app.whenReady().then(async () => {
  dataDir = customDataDir || path.join(app.getPath('userData'), 'data');
  backupDir = path.join(dataDir, 'backups');
  store = new AppStore(dataDir);
  logStore = new LogStore(dataDir);
  configManager = new AntigravityConfigManager(getDefaultAntigravityConfigPath(), backupDir);
  mcpConfigManager = new AntigravityMcpConfigManager(getDefaultAntigravityMcpConfigPath(), backupDir);
  proxyServer = new LocalProxyServer(store, logStore);

  registerIpcHandlers();

  if (store.getData().settings.autoStartProxy && !isSmokeMode) {
    await proxyServer.start().catch(() => {
      // 端口占用时不阻塞窗口启动，界面会清晰提示
    });
  }

  createMainWindow();
  createTray();
});

app.on('before-quit', () => {
  isQuitting = true;
  proxyServer?.stop().catch(() => {});
});

app.on('window-all-closed', () => {
  if (isQuitting || isSmokeMode) {
    app.quit();
  }
});
