import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AntigravityConfigManager,
  ensureDirectoryForOpen,
  upsertProfileWithOptionalSync,
  expandProfileModelsForConfig,
} from '../src/core/configManager';
import { AppStore, atomicWriteFileSync } from '../src/core/store';
import { OFFICIAL_PROFILE_ID, Profile } from '../src/shared/types';

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-cfg-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AntigravityConfigManager', () => {
  it('expands thinking variants and preserves legacy/default semantics', () => {
    const base: Profile = { id: 'expand', name: 'Expand', defaultModelId: 'gemini-4-neon', models: [{ modelId: 'gemini-4-neon', enabled: true }] };
    expect(expandProfileModelsForConfig(base).list).toEqual([{ modelId: 'gemini-4-neon', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true }]);
    const nonDefault = { ...base, models: [{ ...base.models[0], exposeThinkingLevels: ['xhigh' as const] }] };
    const nonDefaultResult = expandProfileModelsForConfig(nonDefault);
    expect(nonDefaultResult.list.map((x) => x.modelId)).toEqual(['gemini-4-neon', 'gemini-4-neon-xhigh']);
    expect(nonDefaultResult.list[1]).toMatchObject({ displayName: 'Gemini 4 Neon (Extra)', provider: 'google', supportsThinking: true });
    const withDefault = { ...base, models: [{ ...base.models[0], thinkingLevel: 'xhigh' as const, exposeThinkingLevels: ['xhigh' as const] }] };
    const defaultResult = expandProfileModelsForConfig(withDefault);
    expect(defaultResult.list.map((x) => x.modelId)).toEqual(['gemini-4-neon-xhigh']);
    expect(defaultResult.defaultModelId).toBe('gemini-4-neon-xhigh');
  });

  it('merges gateway & models losslessly, creates timestamped backups, and restores cleanly', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'config.json');
    const backupDir = path.join(dir, 'backups');

    const original = {
      gateway: {
        enabled: true,
        url: 'http://127.0.0.1:17777',
        apiKey: 'mock-relay-key-0000',
        wireProtocol: 'genai',
      },
      models: {
        defaultModelId: 'gemini-3.8-flash',
        list: [{ modelId: 'gemini-3.8-flash', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true }],
      },
      plugins: { swarm: { enabled: true } },
      sidecars: { 'swarm/swarm_board': { projectId: 'proj-123', schemaVersion: 1 } },
      userSettings: { themeMode: 'THEME_MODE_INHERIT', screenReaderMode: true },
      customUnknownField: { keepMe: 42 },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(original, null, 2), 'utf-8');

    const mgr = new AntigravityConfigManager(cfgPath, backupDir);

    const profile: Profile = {
      id: 'p1',
      name: '主力站',
      defaultModelId: 'gemini-2.5-pro',
      models: [
        { modelId: 'gemini-2.5-pro', enabled: true },
        { modelId: 'disabled-model', enabled: false },
      ],
    };

    const { backup } = mgr.applyProfile(profile, { proxyPort: 17778, localToken: 'agp_local_token_1234' });
    expect(backup).not.toBeNull();
    expect(mgr.listBackups().length).toBe(1);

    const updated = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    // 无关字段 100% 原样保留
    expect(updated.plugins).toEqual(original.plugins);
    expect(updated.sidecars).toEqual(original.sidecars);
    expect(updated.userSettings).toEqual(original.userSettings);
    expect(updated.customUnknownField).toEqual(original.customUnknownField);
    // gateway 与 models 已更新
    expect(updated.gateway.enabled).toBe(true);
    expect(updated.gateway.url).toBe('http://127.0.0.1:17778');
    expect(updated.gateway.apiKey).toBe('agp_local_token_1234');
    expect(updated.gateway.customHeaders['x-goog-api-key']).toBe('agp_local_token_1234');
    expect(updated.models.defaultModelId).toBe('gemini-2.5-pro');
    expect(updated.models.list).toHaveLength(1);

    // 切换为官方原版
    mgr.applyProfile(
      { id: OFFICIAL_PROFILE_ID, name: '官方原版', isBuiltinOfficial: true, models: [] },
      { proxyPort: 17778, localToken: 'agp_local_token_1234' }
    );
    const officialCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    expect(officialCfg.gateway.enabled).toBe(false);
    expect(officialCfg.plugins).toEqual(original.plugins);
    expect(mgr.listBackups().length).toBe(2);

    // 一键还原最初备份
    mgr.restoreBackup(backup!.filename);
    const restored = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    expect(restored).toEqual(original);
  });

  it('detects loopback gateway URL on import and blocks loopback as upstream', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'config.json');
    const backupDir = path.join(dir, 'backups');

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        gateway: {
          enabled: true,
          url: 'http://127.0.0.1:17777',
          apiKey: 'mock-imported-key-9999',
          wireProtocol: 'genai',
        },
        models: {
          defaultModelId: 'gemini-2.5-pro',
          list: [{ modelId: 'gemini-2.5-pro' }],
        },
      }),
      'utf-8'
    );

    const mgr = new AntigravityConfigManager(cfgPath, backupDir);
    const preview = mgr.previewImport();
    expect(preview.isLoopback).toBe(true);
    expect(preview.loopbackWarning).toContain('死循环');
    expect(preview.maskedApiKey).toBe('moc***9999');

    // 试图把 127.0.0.1 导入为上游时必须报错拦截
    expect(() =>
      mgr.buildImportedEntities({
        relayName: 'Bad',
        protocol: 'gemini',
        upstreamBaseUrl: 'http://127.0.0.1:17777',
        profileName: 'P',
      })
    ).toThrow(/死循环/);

    // 填入真实上游地址则成功导入，且沿用原 Key 与模型列表
    const built = mgr.buildImportedEntities({
      relayName: 'GoodRelay',
      protocol: 'gemini',
      upstreamBaseUrl: 'https://relay.example.com',
      profileName: 'MyProfile',
    });
    expect(built.relayInput.baseUrl).toBe('https://relay.example.com');
    expect(built.relayInput.apiKey).toBe('mock-imported-key-9999');
    expect(built.profileModels).toHaveLength(1);
  });

  it('inspectRealConfig covers all 6 alignment & config states cleanly', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'config.json');
    const backupDir = path.join(dir, 'backups');
    const mgr = new AntigravityConfigManager(cfgPath, backupDir);
    const opts = { proxyPort: 17778, localToken: 'agp_tok_abc123' };

    const officialProfile: Profile = {
      id: OFFICIAL_PROFILE_ID,
      name: '官方原版',
      isBuiltinOfficial: true,
      models: [],
    };
    const customProfile: Profile = {
      id: 'p-custom',
      name: '主力站方案',
      defaultModelId: 'gemini-2.5-pro',
      models: [
        { modelId: 'gemini-2.5-pro', enabled: true },
        { modelId: 'claude-sonnet-4-5', enabled: true },
        { modelId: 'disabled-one', enabled: false },
      ],
    };

    // 状态 6：配置文件不存在 -> 不抛错，返回 configExists: false
    const missingOfficial = mgr.inspectRealConfig(officialProfile, opts);
    expect(missingOfficial.configExists).toBe(false);
    expect(missingOfficial.mode).toBe('official');
    expect(missingOfficial.aligned).toBe(true);

    const missingCustom = mgr.inspectRealConfig(customProfile, opts);
    expect(missingCustom.configExists).toBe(false);
    expect(missingCustom.aligned).toBe(false);
    expect(missingCustom.mismatchReasons.length).toBeGreaterThan(0);

    // 状态 1：真实配置为官方模式 + 软件选官方 -> official & aligned: true
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        gateway: { enabled: false, url: 'http://127.0.0.1:17777' },
        models: { defaultModelId: 'gemini-2.5-pro', list: [{ modelId: 'gemini-2.5-pro' }] },
      }),
      'utf-8'
    );
    const s1 = mgr.inspectRealConfig(officialProfile, opts);
    expect(s1.configExists).toBe(true);
    expect(s1.mode).toBe('official');
    expect(s1.aligned).toBe(true);
    expect(s1.mismatchReasons).toEqual([]);

    // 状态 2：真实配置为外部网关（127.0.0.1:17777）+ 软件选官方 -> external-gateway & aligned: false
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        gateway: {
          enabled: true,
          url: 'http://127.0.0.1:17777',
          apiKey: 'mock-other-key',
          wireProtocol: 'genai',
        },
        models: { defaultModelId: 'gemini-3.8-flash', list: [{ modelId: 'gemini-3.8-flash' }] },
      }),
      'utf-8'
    );
    const s2 = mgr.inspectRealConfig(officialProfile, opts);
    expect(s2.mode).toBe('external-gateway');
    expect(s2.aligned).toBe(false);
    expect(s2.gatewayUrl).toBe('http://127.0.0.1:17777');
    expect(s2.mismatchReasons.some((r) => r.includes('官方原版') && r.includes('17777'))).toBe(true);

    // 外部网关 + 软件选自定义方案 -> external-gateway & aligned: false
    const s2Custom = mgr.inspectRealConfig(customProfile, opts);
    expect(s2Custom.mode).toBe('external-gateway');
    expect(s2Custom.aligned).toBe(false);
    expect(s2Custom.mismatchReasons.some((r) => r.includes('17777') && r.includes('17778'))).toBe(true);

    // 状态 3：本软件代理 + 令牌匹配 + 模型与默认模型完全一致 -> managed-proxy & aligned: true
    mgr.applyProfile(customProfile, opts);
    const s3 = mgr.inspectRealConfig(customProfile, opts);
    expect(s3.mode).toBe('managed-proxy');
    expect(s3.tokenMatches).toBe(true);
    expect(s3.aligned).toBe(true);
    expect(s3.mismatchReasons).toEqual([]);

    // 状态 4：本软件代理 + 外部修改了模型列表与默认模型 -> managed-proxy & aligned: false
    const rawS4 = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    rawS4.models.defaultModelId = 'gemini-3.8-flash';
    rawS4.models.list.push({ modelId: 'gemini-3.8-flash', maxTokens: 1048576 });
    fs.writeFileSync(cfgPath, JSON.stringify(rawS4, null, 2), 'utf-8');
    const s4 = mgr.inspectRealConfig(customProfile, opts);
    expect(s4.mode).toBe('managed-proxy');
    expect(s4.aligned).toBe(false);
    expect(s4.mismatchReasons.some((r) => r.includes('模型列表'))).toBe(true);
    expect(s4.mismatchReasons.some((r) => r.includes('默认模型'))).toBe(true);

    // 状态 5：指向本软件端口但令牌不匹配 -> aligned: false
    const rawS5 = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    rawS5.gateway.apiKey = 'wrong_token';
    rawS5.gateway.customHeaders = { 'x-goog-api-key': 'wrong_token' };
    fs.writeFileSync(cfgPath, JSON.stringify(rawS5, null, 2), 'utf-8');
    const s5 = mgr.inspectRealConfig(customProfile, opts);
    expect(s5.tokenMatches).toBe(false);
    expect(s5.aligned).toBe(false);
    expect(s5.mismatchReasons.some((r) => r.includes('令牌'))).toBe(true);
  });

  it('mergeModelsFromRealConfig preserves existing routing bindings and aligns model list', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'config.json');
    const backupDir = path.join(dir, 'backups');
    const opts = { proxyPort: 17778, localToken: 'agp_tok_sync' };

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        gateway: {
          enabled: true,
          url: 'http://127.0.0.1:17778',
          apiKey: opts.localToken,
          wireProtocol: 'genai',
          customHeaders: { 'x-goog-api-key': opts.localToken },
        },
        models: {
          defaultModelId: 'gemini-3.8-flash',
          list: [
            { modelId: 'gemini-2.5-pro', maxTokens: 2000000, maxOutputTokens: 32768, supportsImages: true },
            { modelId: 'gemini-3.8-flash', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: false },
          ],
        },
      }),
      'utf-8'
    );

    const mgr = new AntigravityConfigManager(cfgPath, backupDir);
    const profile: Profile = {
      id: 'p-sync',
      name: '混搭方案',
      defaultRelayId: 'relay-default',
      defaultModelId: 'gemini-2.5-pro',
      models: [
        {
          modelId: 'gemini-2.5-pro',
          enabled: true,
          relayId: 'relay-custom-a',
          upstreamModelId: 'my-pro-alias',
        },
        {
          modelId: 'claude-old',
          enabled: true,
          relayId: 'relay-claude',
          upstreamModelId: 'claude-3-7',
        },
      ],
    };

    const merged = mgr.mergeModelsFromRealConfig(profile);
    expect(merged.defaultModelId).toBe('gemini-3.8-flash');

    const pro = merged.models.find((m) => m.modelId === 'gemini-2.5-pro');
    expect(pro?.enabled).toBe(true);
    expect(pro?.relayId).toBe('relay-custom-a');
    expect(pro?.upstreamModelId).toBe('my-pro-alias');
    expect(pro?.maxTokens).toBe(2000000);
    expect(pro?.maxOutputTokens).toBe(32768);

    const flash = merged.models.find((m) => m.modelId === 'gemini-3.8-flash');
    expect(flash?.enabled).toBe(true);
    expect(flash?.relayId).toBe('relay-default');
    expect(flash?.supportsImages).toBe(false);

    const oldClaude = merged.models.find((m) => m.modelId === 'claude-old');
    expect(oldClaude?.enabled).toBe(false);
    expect(oldClaude?.relayId).toBe('relay-claude');
    expect(oldClaude?.upstreamModelId).toBe('claude-3-7');

    // 同步后与真实配置完全对齐
    const afterStatus = mgr.inspectRealConfig(merged, opts);
    expect(afterStatus.aligned).toBe(true);
  });

  it('auto-syncs active custom profile to temp config.json on save and skips inactive profiles', () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, 'app-data');
    const cfgPath = path.join(dir, 'config.json');
    const backupDir = path.join(dir, 'backups');

    const initialReal = {
      gateway: { enabled: false },
      plugins: { keepPlugin: { enabled: true } },
      userSettings: { themeMode: 'DARK' },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(initialReal, null, 2), 'utf-8');

    const store = new AppStore(dataDir);
    const mgr = new AntigravityConfigManager(cfgPath, backupDir);

    const pActive = store.upsertProfile({
      name: '主力方案',
      defaultModelId: 'gemini-2.5-pro',
      models: [{ modelId: 'gemini-2.5-pro', enabled: true }],
    });
    const pInactive = store.upsertProfile({
      name: '备用方案',
      defaultModelId: 'claude-sonnet-4-5',
      models: [{ modelId: 'claude-sonnet-4-5', enabled: true }],
    });

    store.setActiveProfileId(pActive.id);

    // 1. 保存非激活方案，即使传 syncToRealConfig: true 也绝不触碰 config.json
    const resInactive = upsertProfileWithOptionalSync(
      store,
      mgr,
      { ...pInactive, models: [{ modelId: 'claude-sonnet-4-5', enabled: true }, { modelId: 'gpt-5', enabled: true }] },
      { syncToRealConfig: true }
    );
    expect(resInactive.syncedToReal).toBe(false);
    expect(resInactive.backup).toBeNull();
    expect(JSON.parse(fs.readFileSync(cfgPath, 'utf-8'))).toEqual(initialReal);

    // 2. 保存当前已激活自定义方案且 syncToRealConfig: true -> 自动备份并无损写回 config.json
    const resActive = upsertProfileWithOptionalSync(
      store,
      mgr,
      {
        ...pActive,
        defaultModelId: 'gemini-3.8-flash',
        models: [
          { modelId: 'gemini-2.5-pro', enabled: true },
          { modelId: 'gemini-3.8-flash', enabled: true },
        ],
      },
      { syncToRealConfig: true }
    );
    expect(resActive.syncedToReal).toBe(true);
    expect(resActive.backup).not.toBeNull();
    expect(mgr.listBackups().length).toBe(1);

    const written = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    expect(written.plugins).toEqual(initialReal.plugins);
    expect(written.userSettings).toEqual(initialReal.userSettings);
    expect(written.gateway.enabled).toBe(true);
    expect(written.models.defaultModelId).toBe('gemini-3.8-flash');
    expect(written.models.list.map((m: { modelId: string }) => m.modelId)).toEqual([
      'gemini-2.5-pro',
      'gemini-3.8-flash',
    ]);
  });

  it('ensureDirectoryForOpen creates missing directory when ensureDir is true', () => {
    const dir = makeTempDir();
    const nested = path.join(dir, 'generated', 'images', 'subdir');
    expect(fs.existsSync(nested)).toBe(false);
    expect(ensureDirectoryForOpen(nested, false)).toBe(false);
    expect(fs.existsSync(nested)).toBe(false);

    expect(ensureDirectoryForOpen(nested, true)).toBe(true);
    expect(fs.existsSync(nested)).toBe(true);
  });
});

it('uses distinct staging files for overlapping atomic writes in the same millisecond', () => {
  const dir = makeTempDir();
  const target = path.join(dir, 'same.json');
  const now = vi.spyOn(Date, 'now').mockReturnValue(123);
  const renameSync = fs.renameSync;
  const staged: string[] = [];
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
    staged.push(String(source));
    if (staged.length === 1) atomicWriteFileSync(target, 'inner');
    return renameSync(source, destination);
  });
  try {
    atomicWriteFileSync(target, 'outer');
    expect(new Set(staged).size).toBe(2);
    expect(fs.readFileSync(target, 'utf8')).toBe('outer');
    expect(fs.readdirSync(dir)).toEqual(['same.json']);
  } finally {
    rename.mockRestore();
    now.mockRestore();
  }
});

it('removes the staging file and preserves the original exception if rename fails', () => {
  const dir = makeTempDir();
  const target = path.join(dir, 'same.json');
  fs.writeFileSync(target, 'original');
  const failure = new Error('rename failed');
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw failure; });
  try {
    expect(() => atomicWriteFileSync(target, 'replacement')).toThrow(failure);
    expect(fs.readdirSync(dir)).toEqual(['same.json']);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
  } finally {
    rename.mockRestore();
  }
});
