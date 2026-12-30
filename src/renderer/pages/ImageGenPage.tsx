import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  FolderOpen,
  Image as ImageIcon,
  Link2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Unlink,
} from 'lucide-react';
import type {
  AppSnapshot,
  ImageApiMode,
  ImageExtraParam,
  ImageExtraParamType,
  ImageGenConfig,
  ImageTestResult,
  Relay,
} from '../../shared/types';

interface Props {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
}

const SIZE_PRESETS = [
  { value: 'auto', label: '自动（由模型决定）' },
  { value: '1K', label: '1K（高清）' },
  { value: '2K', label: '2K（超清）' },
  { value: '4K', label: '4K（极清）' },
  { value: '8K', label: '8K（超极清）' },
  { value: '1024x1024', label: '1024x1024（方形）' },
  { value: '1536x1024', label: '1536x1024（横图）' },
  { value: '1024x1536', label: '1024x1536（竖图）' },
];

const RATIO_PRESETS = [
  { value: '', label: '不指定（由模型决定）' },
  { value: '1:1', label: '1:1（正方形）' },
  { value: '16:9', label: '16:9（宽屏横图）' },
  { value: '9:16', label: '9:16（手机竖屏）' },
  { value: '4:3', label: '4:3（经典横图）' },
  { value: '3:4', label: '3:4（人像竖图）' },
  { value: '3:2', label: '3:2（相机横图）' },
  { value: '2:3', label: '2:3（相机竖图）' },
  { value: '5:4', label: '5:4（宽幅画报）' },
  { value: '4:5', label: '4:5（社交竖图）' },
  { value: '21:9', label: '21:9（超宽画幅）' },
  { value: '4:1', label: '4:1（超宽横幅）' },
  { value: '1:4', label: '1:4（超长竖图）' },
  { value: '8:1', label: '8:1（极宽横幅）' },
  { value: '1:8', label: '1:8（极长竖图）' },
];

const API_MODE_OPTIONS: Array<{ value: ImageApiMode; label: string }> = [
  { value: 'auto', label: '自动识别（Gemini 站走原生 / OpenAI 站走 Images）' },
  { value: 'gemini-native', label: 'Gemini 原生生图（:generateContent）' },
  { value: 'openai-images', label: 'OpenAI 图片接口（/v1/images/generations & edits）' },
  { value: 'openai-chat', label: 'OpenAI 对话接口（/v1/chat/completions 返回图片）' },
];

const PARAM_TYPE_OPTIONS: Array<{ value: ImageExtraParamType; label: string }> = [
  { value: 'string', label: '字符串' },
  { value: 'number', label: '数字' },
  { value: 'boolean', label: '布尔值' },
  { value: 'json', label: 'JSON' },
];

function validateExtraParam(item: ImageExtraParam): string | null {
  if (!item.key.trim()) return null;
  if (item.type === 'number') {
    const trimmed = item.value.trim();
    if (!trimmed || !Number.isFinite(Number(trimmed))) return '请输入有效数字（如 28 或 0.8）';
  } else if (item.type === 'boolean') {
    const lower = item.value.trim().toLowerCase();
    if (lower !== 'true' && lower !== 'false') return '请填写 true 或 false';
  } else if (item.type === 'json') {
    try {
      JSON.parse(item.value);
    } catch {
      return 'JSON 格式有误，请检查引号或括号';
    }
  }
  return null;
}

function protocolBadgeText(protocol: Relay['protocol']): string {
  if (protocol === 'gemini') return 'Gemini';
  if (protocol === 'openai') return 'OpenAI';
  return 'Claude';
}

export default function ImageGenPage({ snapshot, onRefresh, onToast }: Props) {
  const relays = snapshot.data.relays;
  const mcpStatus = snapshot.mcpImageStatus;

  const [draft, setDraft] = useState<ImageGenConfig>(() => structuredClone(snapshot.data.imageGen));
  const [saving, setSaving] = useState(false);
  const [mcpBusy, setMcpBusy] = useState(false);

  const [testTarget, setTestTarget] = useState<'native' | 'mcp'>('native');
  const [testPrompt, setTestPrompt] = useState('一只戴草帽的橘猫，坐在阳光温暖的小院里，写实摄影风格');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ImageTestResult | null>(null);

  const imageGenJson = JSON.stringify(snapshot.data.imageGen);
  useEffect(() => {
    setDraft(structuredClone(snapshot.data.imageGen));
  }, [imageGenJson]);

  const isCustomSize = useMemo(
    () => !SIZE_PRESETS.some((p) => p.value === draft.defaultSize),
    [draft.defaultSize]
  );

  const isCustomRatio = useMemo(
    () => !RATIO_PRESETS.some((p) => p.value === draft.defaultAspectRatio),
    [draft.defaultAspectRatio]
  );

  const nativeRelay = relays.find((r) => r.id === draft.native.relayId);
  const mcpRelay = relays.find((r) => r.id === draft.mcp.relayId);

  const paramErrors = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of draft.extraParams) {
      const err = validateExtraParam(p);
      if (err) map[p.id] = err;
    }
    return map;
  }, [draft.extraParams]);

  const hasParamErrors = Object.keys(paramErrors).length > 0;

  const handleSave = async () => {
    if (hasParamErrors) {
      onToast('自定义扩展参数中有格式错误，请先修正后再保存');
      return;
    }
    setSaving(true);
    try {
      await window.antigravityApi.updateImageGen(draft);
      await onRefresh();
      onToast('生图设置已保存并立即生效');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleAddParam = () => {
    setDraft((prev) => ({
      ...prev,
      extraParams: [
        ...prev.extraParams,
        {
          id: `p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          key: '',
          type: 'string',
          value: '',
        },
      ],
    }));
  };

  const handleUpdateParam = (id: string, patch: Partial<ImageExtraParam>) => {
    setDraft((prev) => ({
      ...prev,
      extraParams: prev.extraParams.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    }));
  };

  const handleRemoveParam = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      extraParams: prev.extraParams.filter((item) => item.id !== id),
    }));
  };

  const handleBrowseSaveDir = async () => {
    const picked = await window.antigravityApi.browseImageSaveDir();
    if (picked) {
      setDraft((prev) => ({ ...prev, saveDir: picked }));
    }
  };

  const handleResetSaveDir = () => {
    setDraft((prev) => ({ ...prev, saveDir: snapshot.defaultImageSaveDir }));
    onToast('已恢复默认图片保存目录（点击右上角「保存生图设置」后生效）');
  };

  const handleInstallMcp = async () => {
    setMcpBusy(true);
    try {
      // 接入前如参数无错顺手保存当前生图设置，避免刚选的模型未落盘
      if (!hasParamErrors) {
        await window.antigravityApi.updateImageGen(draft);
      }
      const res = await window.antigravityApi.installMcpImage();
      await onRefresh();
      onToast(
        res.backup
          ? `已无损接入 Antigravity（已自动备份原 mcp_config.json：${res.backup.filename}）`
          : '已成功接入 Antigravity MCP 生图工具'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusy(false);
    }
  };

  const handleUninstallMcp = async () => {
    setMcpBusy(true);
    try {
      const res = await window.antigravityApi.uninstallMcpImage();
      await onRefresh();
      onToast(
        res.backup
          ? `已取消接入（已保留其他 MCP 服务并自动备份：${res.backup.filename}）`
          : '已取消接入内置 MCP 生图工具'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusy(false);
    }
  };

  const handleTestImage = async () => {
    if (hasParamErrors) {
      onToast('自定义扩展参数中有格式错误，请先修正后再测试');
      return;
    }
    if (!testPrompt.trim()) {
      onToast('请先输入测试生图提示词');
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await window.antigravityApi.testImageGen({
        target: testTarget,
        prompt: testPrompt.trim(),
        draftConfig: draft,
      });
      setTestResult(res);
      await onRefresh();
      if (res.ok) {
        onToast(`测试生图成功（耗时 ${res.durationMs}ms，共 ${res.images.length} 张）`);
      } else {
        onToast(`测试生图失败：${res.errorMessage || '未知错误'}`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">生图设置</h1>
          <p className="page-desc">
            统一管理 Antigravity 原生生图拦截与内置 MCP 生图工具（generate_image），直接复用现有中转站与密钥
          </p>
        </div>
        <button className="btn btn-primary" onClick={handleSave} disabled={saving || hasParamErrors}>
          <Save size={15} />
          {saving ? '保存中...' : '保存生图设置'}
        </button>
      </div>

      {relays.length === 0 && (
        <div className="alert alert-warn">
          尚未添加任何中转站。请先前往左侧「中转站」页面添加至少一个支持生图的中转站，再回来选择生图模型。
        </div>
      )}

      {/* 区块 1：路线 A - Antigravity 原生生图拦截 */}
      <div className="card">
        <div className="card-title">
          <span className="row" style={{ gap: 8 }}>
            <Sparkles size={16} />
            Antigravity 原生生图（自动拦截改道）
          </span>
          <label className="row" style={{ cursor: 'pointer', fontWeight: 500, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={draft.native.enabled}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  native: { ...prev.native, enabled: e.target.checked },
                }))
              }
            />
            <span>{draft.native.enabled ? '已启用拦截' : '未启用'}</span>
          </label>
        </div>

        <div className="grid-2">
          <div className="form-group">
            <label className="form-label">生图中转站</label>
            <select
              className="select"
              value={draft.native.relayId || ''}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  native: { ...prev.native, relayId: e.target.value || undefined },
                }))
              }
            >
              <option value="">-- 请选择中转站 --</option>
              {relays.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} [{protocolBadgeText(r.protocol)}]{r.enabled ? '' : '（已停用）'}
                </option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">生图模型（可下拉选择或直接手动输入）</label>
            <input
              className="input mono"
              list="native-image-model-list"
              placeholder="例如 gemini-3-pro-image-preview / gpt-image-1 / flux-pro"
              value={draft.native.model}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  native: { ...prev.native, model: e.target.value },
                }))
              }
            />
            <datalist id="native-image-model-list">
              {(nativeRelay?.cachedModels || []).map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </div>
        </div>

        <div className="form-group">
          <label className="form-label">上游接口模式</label>
          <select
            className="select"
            value={draft.native.apiMode}
            onChange={(e) =>
              setDraft((prev) => ({
                ...prev,
                native: { ...prev.native, apiMode: e.target.value as ImageApiMode },
              }))
            }
          >
            {API_MODE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <div className="form-hint">
            启用后，Antigravity 发出的原生生图请求（含 IMAGE 模态、:predict 路由或生图模型名）会自动改道至此模型，普通聊天与代码对话不受影响。
          </div>
        </div>

        <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
          <input
            type="checkbox"
            checked={Boolean(draft.saveNativeToDisk)}
            onChange={(e) => setDraft((prev) => ({ ...prev, saveNativeToDisk: e.target.checked }))}
          />
          <span>原生生图出图时，同时保存一份图片副本到下方的「默认图片保存目录」</span>
        </label>
      </div>

      {/* 区块 2：路线 B - 内置 MCP 生图工具 */}
      <div className="card">
        <div className="card-title">
          <span className="row" style={{ gap: 8 }}>
            <Link2 size={16} />
            内置 MCP 生图工具（generate_image）
          </span>
          <span
            className={`badge ${
              mcpStatus.installed
                ? mcpStatus.synced
                  ? 'badge-green'
                  : 'badge-amber'
                : 'badge-gray'
            }`}
          >
            {mcpStatus.installed
              ? mcpStatus.synced
                ? '已接入 Antigravity'
                : '已接入（需重新同步）'
              : '未接入'}
          </span>
        </div>

        <div className="form-group">
          <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
            <input
              type="checkbox"
              checked={draft.mcp.followNative}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  mcp: { ...prev.mcp, followNative: e.target.checked },
                }))
              }
            />
            <span>跟随上方「Antigravity 原生生图」的中转站与模型设置（推荐）</span>
          </label>
        </div>

        {!draft.mcp.followNative && (
          <>
            <div className="grid-2">
              <div className="form-group">
                <label className="form-label">MCP 独立生图中转站</label>
                <select
                  className="select"
                  value={draft.mcp.relayId || ''}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      mcp: { ...prev.mcp, relayId: e.target.value || undefined },
                    }))
                  }
                >
                  <option value="">-- 请选择中转站 --</option>
                  {relays.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} [{protocolBadgeText(r.protocol)}]{r.enabled ? '' : '（已停用）'}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label className="form-label">MCP 独立生图模型</label>
                <input
                  className="input mono"
                  list="mcp-image-model-list"
                  placeholder="例如 gpt-image-1 / gemini-3-pro-image-preview"
                  value={draft.mcp.model}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      mcp: { ...prev.mcp, model: e.target.value },
                    }))
                  }
                />
                <datalist id="mcp-image-model-list">
                  {(mcpRelay?.cachedModels || []).map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </div>
            </div>

            <div className="form-group">
              <label className="form-label">MCP 上游接口模式</label>
              <select
                className="select"
                value={draft.mcp.apiMode}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    mcp: { ...prev.mcp, apiMode: e.target.value as ImageApiMode },
                  }))
                }
              >
                {API_MODE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        <div className="alert alert-info" style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>{mcpStatus.message}</div>
          <div style={{ fontSize: 12 }}>
            本地端点：<span className="mono">{mcpStatus.serverUrl}</span>（受本机访问令牌保护，仅本机可用）
          </div>
          <div style={{ fontSize: 12, marginTop: 2 }}>
            配置文件：<span className="mono">{mcpStatus.mcpConfigPath}</span>
            {mcpStatus.otherServers.length > 0 && (
              <> · 已保留现有其他 MCP 服务：{mcpStatus.otherServers.join('、')}</>
            )}
          </div>
        </div>

        <div className="row">
          {!mcpStatus.installed ? (
            <button className="btn btn-primary" onClick={handleInstallMcp} disabled={mcpBusy}>
              <Link2 size={14} />
              {mcpBusy ? '正在接入...' : '一键接入 Antigravity'}
            </button>
          ) : (
            <>
              <button className="btn btn-primary" onClick={handleInstallMcp} disabled={mcpBusy}>
                <RefreshCw size={14} />
                {mcpBusy ? '同步中...' : mcpStatus.synced ? '重新同步配置' : '立即同步端口与令牌'}
              </button>
              <button className="btn btn-danger" onClick={handleUninstallMcp} disabled={mcpBusy}>
                <Unlink size={14} />
                取消接入
              </button>
            </>
          )}
          <span className="form-hint" style={{ marginTop: 0 }}>
            写入前会自动备份原 mcp_config.json，绝不触碰你原有的其他 MCP 服务；修改后重启 Antigravity 即可调用 generate_image（支持文生图与本地参考图改图）。
          </span>
        </div>
      </div>

      {/* 区块 3：默认尺寸、比例与图片链接转数据 */}
      <div className="card">
        <div className="card-title">默认出图参数</div>

        <div className="grid-2">
          <div className="form-group">
            <label className="form-label">默认尺寸 / 分辨率</label>
            <select
              className="select"
              value={isCustomSize ? '__custom__' : draft.defaultSize}
              onChange={(e) => {
                const v = e.target.value;
                setDraft((prev) => ({
                  ...prev,
                  defaultSize: v === '__custom__' ? '2048x2048' : v,
                }));
              }}
            >
              {SIZE_PRESETS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
              <option value="__custom__">自定义尺寸...</option>
            </select>
            {isCustomSize && (
              <input
                className="input mono"
                style={{ marginTop: 8 }}
                placeholder="例如 2048x2048 或 3K"
                value={draft.defaultSize}
                onChange={(e) => setDraft((prev) => ({ ...prev, defaultSize: e.target.value }))}
              />
            )}
            <div className="form-hint">
              1K / 2K / 4K / 8K 为独立分辨率档位，与画面比例解耦；若第三方 OpenAI 接口拒收档位写法，会自动按 Nano Banana 3 官方「档位 × 比例」像素表换算重试。单次请求已指定尺寸时以单次请求为准。
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">默认画面比例</label>
            <select
              className="select"
              value={isCustomRatio ? '__custom__' : draft.defaultAspectRatio}
              onChange={(e) => {
                const v = e.target.value;
                setDraft((prev) => ({
                  ...prev,
                  defaultAspectRatio: v === '__custom__' ? '16:10' : v,
                }));
              }}
            >
              {RATIO_PRESETS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
              <option value="__custom__">自定义比例...</option>
            </select>
            {isCustomRatio && (
              <input
                className="input mono"
                style={{ marginTop: 8 }}
                placeholder="例如 16:10 或 2:1"
                value={draft.defaultAspectRatio}
                onChange={(e) => setDraft((prev) => ({ ...prev, defaultAspectRatio: e.target.value }))}
              />
            )}
            <div className="form-hint">
              转发时自动附带 aspect_ratio；如果第三方模型不支持该参数（返回 400/422），会自动去掉比例参数重试 1 次回退。
            </div>
          </div>
        </div>

        <div className="form-group" style={{ marginBottom: 0 }}>
          <label className="row" style={{ cursor: 'pointer', fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={draft.convertUrlToBase64}
              onChange={(e) => setDraft((prev) => ({ ...prev, convertUrlToBase64: e.target.checked }))}
            />
            <span>图片链接转成图片数据（默认开启）</span>
          </label>
          <div className="form-hint">
            当中转站只返回 http/https 图片外链时，由本地代理自动下载（30 秒超时、25MB 上限）并转为 base64 图片数据交给 Antigravity 直接展示与保存；关闭时原样返回链接。
          </div>
        </div>
      </div>

      {/* 区块 4：自定义扩展参数 */}
      <div className="card">
        <div className="card-title">
          <span>自定义扩展参数（自动合入上游生图请求体）</span>
          <button type="button" className="btn btn-sm" onClick={handleAddParam}>
            <Plus size={14} />
            添加参数
          </button>
        </div>

        {draft.extraParams.length === 0 ? (
          <div className="form-hint" style={{ marginTop: 0 }}>
            暂无扩展参数。如果你的生图模型需要额外字段（例如 <span className="mono">resolution</span>、
            <span className="mono">watermark</span>、<span className="mono">steps</span>、<span className="mono">quality</span>），点击右上角「添加参数」即可自由增删。
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {draft.extraParams.map((item) => {
              const err = paramErrors[item.id];
              return (
                <div key={item.id}>
                  <div className="row" style={{ flexWrap: 'nowrap', alignItems: 'center' }}>
                    <input
                      className="input mono"
                      style={{ flex: 2 }}
                      placeholder="参数名（如 watermark）"
                      value={item.key}
                      onChange={(e) => handleUpdateParam(item.id, { key: e.target.value })}
                    />
                    <select
                      className="select"
                      style={{ width: 110, flexShrink: 0 }}
                      value={item.type}
                      onChange={(e) =>
                        handleUpdateParam(item.id, {
                          type: e.target.value as ImageExtraParamType,
                          value: e.target.value === 'boolean' && !item.value ? 'false' : item.value,
                        })
                      }
                    >
                      {PARAM_TYPE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <input
                      className="input mono"
                      style={{ flex: 3 }}
                      placeholder={
                        item.type === 'boolean'
                          ? 'true 或 false'
                          : item.type === 'number'
                            ? '例如 28'
                            : item.type === 'json'
                              ? '例如 {"guidance": 7.5}'
                              : '参数值'
                      }
                      value={item.value}
                      onChange={(e) => handleUpdateParam(item.id, { value: e.target.value })}
                    />
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      style={{ flexShrink: 0 }}
                      onClick={() => handleRemoveParam(item.id)}
                      title="删除该参数"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  {err && (
                    <div style={{ color: 'var(--danger)', fontSize: 12, marginTop: 4 }}>{err}</div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 区块 5：默认图片保存目录 */}
      <div className="card">
        <div className="card-title">默认图片保存目录</div>
        <div className="row" style={{ flexWrap: 'nowrap', marginBottom: 8 }}>
          <input
            className="input mono"
            readOnly
            value={draft.saveDir}
            title={draft.saveDir}
          />
          <button type="button" className="btn" style={{ flexShrink: 0 }} onClick={handleBrowseSaveDir}>
            <FolderOpen size={14} />
            选择目录
          </button>
          <button
            type="button"
            className="btn"
            style={{ flexShrink: 0 }}
            onClick={() => window.antigravityApi.openPathInExplorer(draft.saveDir, true)}
          >
            打开目录
          </button>
          <button type="button" className="btn" style={{ flexShrink: 0 }} onClick={handleResetSaveDir}>
            <RotateCcw size={14} />
            恢复默认
          </button>
        </div>
        <div className="form-hint">
          MCP 生图工具、一键测试生图以及开启落盘留档的原生生图，都会自动创建该目录并将生成的图片保存在里面。
        </div>
      </div>

      {/* 区块 6：一键测试生图预览 */}
      <div className="card">
        <div className="card-title">
          <span className="row" style={{ gap: 8 }}>
            <ImageIcon size={16} />
            一键测试生图预览
          </span>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className={`btn btn-sm ${testTarget === 'native' ? 'btn-primary' : ''}`}
              onClick={() => setTestTarget('native')}
            >
              测试原生生图目标
            </button>
            <button
              type="button"
              className={`btn btn-sm ${testTarget === 'mcp' ? 'btn-primary' : ''}`}
              onClick={() => setTestTarget('mcp')}
            >
              测试 MCP 生图目标
            </button>
          </div>
        </div>

        <div className="row" style={{ flexWrap: 'nowrap', marginBottom: 12 }}>
          <input
            className="input"
            placeholder="输入一句简短的生图测试提示词..."
            value={testPrompt}
            onChange={(e) => setTestPrompt(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-primary"
            style={{ flexShrink: 0 }}
            onClick={handleTestImage}
            disabled={testing || hasParamErrors}
          >
            <Play size={14} />
            {testing ? '生图中...' : '立即测试生图'}
          </button>
        </div>

        {testResult && (
          testResult.ok ? (
            <div className="alert alert-success" style={{ marginBottom: 0 }}>
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                <span className="row" style={{ gap: 6, fontWeight: 600 }}>
                  <CheckCircle2 size={16} />
                  生图成功 · {testResult.relayName} / {testResult.model}（{testResult.apiMode}，耗时 {testResult.durationMs}ms）
                </span>
                {testResult.aspectRatioRetried && (
                  <span className="badge badge-amber">已自动移除 aspect_ratio 回退重试成功</span>
                )}
              </div>
              <div className="row" style={{ alignItems: 'flex-start', gap: 14 }}>
                {testResult.images.map((img, idx) => (
                  <div
                    key={idx}
                    style={{
                      background: 'var(--card)',
                      border: '1px solid var(--border)',
                      borderRadius: 10,
                      padding: 10,
                      maxWidth: 300,
                    }}
                  >
                    {img.base64Data ? (
                      <img
                        src={`data:${img.mimeType};base64,${img.base64Data}`}
                        alt={`测试结果 ${idx + 1}`}
                        style={{
                          width: '100%',
                          maxHeight: 240,
                          objectFit: 'contain',
                          borderRadius: 6,
                          display: 'block',
                        }}
                      />
                    ) : img.url ? (
                      <div style={{ fontSize: 12, wordBreak: 'break-all' }}>
                        外链图片：<span className="mono">{img.url}</span>
                      </div>
                    ) : null}
                    {img.savedPath && (
                      <div className="form-hint mono" style={{ wordBreak: 'break-all', marginTop: 6 }}>
                        已保存：{img.savedPath}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="alert alert-error" style={{ marginBottom: 0 }}>
              <strong>测试生图失败：</strong>
              {testResult.errorMessage || '请检查中转站配置、生图模型名称或接口模式'}
            </div>
          )
        )}
      </div>
    </div>
  );
}
