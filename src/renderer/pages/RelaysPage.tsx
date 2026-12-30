import React, { useState } from 'react';
import { Plus, Pencil, Trash2, Activity, Wrench, Eye, EyeOff, RefreshCw, Layers } from 'lucide-react';
import type { AppSnapshot, ProfileModel, Relay, RelayProtocol, RelayTestResult } from '../../shared/types';
import { maskApiKey } from '../../shared/redact';

interface Props {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
  onCreatedProfile?: (profileId: string) => void;
}

const PROTOCOL_LABELS: Record<RelayProtocol, string> = {
  gemini: 'Gemini 原生 (genai)',
  openai: 'OpenAI 兼容 (/v1/chat/completions)',
  claude: 'Claude / Anthropic (/v1/messages)',
};

interface RelayFormState {
  id?: string;
  name: string;
  protocol: RelayProtocol;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  note: string;
}

const EMPTY_FORM: RelayFormState = {
  name: '',
  protocol: 'gemini',
  baseUrl: 'https://',
  apiKey: '',
  enabled: true,
  note: '',
};

export default function RelaysPage({ snapshot, onRefresh, onToast, onCreatedProfile }: Props) {
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<RelayFormState>(EMPTY_FORM);
  const [showKey, setShowKey] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, RelayTestResult>>({});

  const openNew = () => {
    setForm(EMPTY_FORM);
    setShowKey(false);
    setModalOpen(true);
  };

  const openEdit = (r: Relay) => {
    setForm({
      id: r.id,
      name: r.name,
      protocol: r.protocol,
      baseUrl: r.baseUrl,
      apiKey: '',
      enabled: r.enabled,
      note: r.note || '',
    });
    setShowKey(false);
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await window.antigravityApi.upsertRelay(form);
      setModalOpen(false);
      onToast(form.id ? '已更新中转站配置' : '已添加新的中转站');
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (r: Relay) => {
    if (!window.confirm(`确定要删除中转站「${r.name}」吗？`)) return;
    await window.antigravityApi.deleteRelay(r.id);
    onToast(`已删除「${r.name}」`);
    await onRefresh();
  };

  const handleToggleEnabled = async (r: Relay) => {
    await window.antigravityApi.upsertRelay({ ...r, enabled: !r.enabled });
    onToast(r.enabled ? `已停用「${r.name}」` : `已启用「${r.name}」`);
    await onRefresh();
  };

  const handleTest = async (r: Relay, includeToolCall: boolean) => {
    let testModel: string | undefined;
    if (includeToolCall) {
      const ok = window.confirm(
        `「含工具调用测试」会向「${r.name}」发送一次极简请求（会消耗极少量额度），用来验证能否驱动 Antigravity 的文件/终端工具。继续吗？`
      );
      if (!ok) return;
      testModel = r.cachedModels?.[0];
    }
    setTestingId(r.id);
    try {
      const res = await window.antigravityApi.testRelay(r.id, { includeToolCall, testModel });
      setTestResults((prev) => ({ ...prev, [r.id]: res }));
      onToast(res.summary);
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingId(null);
    }
  };

  const handleFetchModels = async (r: Relay) => {
    setTestingId(r.id);
    try {
      const res = await window.antigravityApi.fetchRelayModels(r.id);
      onToast(res.message);
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingId(null);
    }
  };

  const handleQuickCreateProfile = async (r: Relay) => {
    try {
      const cached = r.cachedModels && r.cachedModels.length > 0 ? r.cachedModels : [];
      const realModels = snapshot.realConfig.modelIds || [];
      const sourceIds = cached.length > 0 ? cached : realModels;
      const models: ProfileModel[] = sourceIds.map((modelId, idx) => ({
        modelId,
        enabled: cached.length > 0 ? idx < 15 : true,
        relayId: r.id,
        maxTokens: 1048576,
        maxOutputTokens: 65536,
        supportsImages: true,
      }));
      const defaultModelId =
        cached.length > 0
          ? cached[0]
          : realModels.includes(snapshot.realConfig.defaultModelId)
            ? snapshot.realConfig.defaultModelId
            : realModels[0];

      const res = await window.antigravityApi.upsertProfile({
        name: `${r.name}方案`,
        description: `基于中转站「${r.name}」一键生成`,
        defaultRelayId: r.id,
        defaultModelId,
        models,
      });
      await onRefresh();
      if (models.length > 0) {
        onToast(
          `已创建方案「${res.profile.name}」（预置 ${models.filter((m) => m.enabled).length} 个模型），可检查后点击「保存并应用」`
        );
      } else {
        onToast(`已创建方案「${res.profile.name}」，请先拉取或手动添加模型`);
      }
      onCreatedProfile?.(res.profile.id);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">中转站管理</h1>
          <p className="page-desc">
            支持 Gemini 原生、OpenAI 兼容、Claude 三种协议，可随时拉取模型列表与体检连通性
          </p>
        </div>
        <button className="btn btn-primary" onClick={openNew}>
          <Plus size={15} />
          新增中转站
        </button>
      </div>

      {snapshot.data.relays.length === 0 ? (
        <div className="card empty-state">
          <p>还没有添加任何中转站。</p>
          <button className="btn btn-primary" onClick={openNew}>
            <Plus size={15} />
            立即添加第一个中转站
          </button>
        </div>
      ) : (
        snapshot.data.relays.map((r) => {
          const res = testResults[r.id];
          const isTesting = testingId === r.id;
          return (
            <div className="card" key={r.id}>
              <div className="card-title">
                <div className="row">
                  <span>{r.name}</span>
                  <span className="badge badge-blue">{PROTOCOL_LABELS[r.protocol]}</span>
                  <span className={`badge ${r.enabled ? 'badge-green' : 'badge-gray'}`}>
                    {r.enabled ? '已启用' : '已停用'}
                  </span>
                  {r.cachedModels && r.cachedModels.length > 0 && (
                    <span className="badge badge-gray">{r.cachedModels.length} 个模型</span>
                  )}
                </div>
                <div className="row">
                  {r.enabled && (
                    <button
                      className="btn btn-primary btn-sm"
                      disabled={isTesting}
                      onClick={() => handleQuickCreateProfile(r)}
                      title="直接基于此中转站快速创建一套情景方案并跳转到模型配置"
                    >
                      <Layers size={13} />
                      一键建方案
                    </button>
                  )}
                  <button className="btn btn-sm" disabled={isTesting} onClick={() => handleFetchModels(r)}>
                    <RefreshCw size={13} />
                    拉取模型
                  </button>
                  <button className="btn btn-sm" disabled={isTesting} onClick={() => handleTest(r, false)}>
                    <Activity size={13} />
                    {isTesting ? '检测中...' : '免额度体检'}
                  </button>
                  <button className="btn btn-sm" disabled={isTesting} onClick={() => handleTest(r, true)}>
                    <Wrench size={13} />
                    测工具调用
                  </button>
                  <button className="btn btn-sm" onClick={() => handleToggleEnabled(r)}>
                    {r.enabled ? '停用' : '启用'}
                  </button>
                  <button className="btn btn-sm" onClick={() => openEdit(r)}>
                    <Pencil size={13} />
                    编辑
                  </button>
                  <button className="btn btn-sm btn-danger" onClick={() => handleDelete(r)}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>

              <div className="row" style={{ color: 'var(--text-muted)', fontSize: 13 }}>
                <span>
                  地址：<span className="mono">{r.baseUrl}</span>
                </span>
                <span>·</span>
                <span>
                  密钥：<span className="mono">{r.maskedApiKey || (r.hasApiKey ? '已配置' : '未配置')}</span>
                </span>
                {r.note && (
                  <>
                    <span>·</span>
                    <span>备注：{r.note}</span>
                  </>
                )}
              </div>

              {(res || r.lastTestSummary) && (
                <div
                  className={`alert ${(res ? res.ok : r.lastTestOk) ? 'alert-success' : 'alert-warn'}`}
                  style={{ marginTop: 12, marginBottom: 0 }}
                >
                  <div>{res ? res.summary : r.lastTestSummary}</div>
                  {res?.toolCallChecked && res.toolCallMessage && (
                    <div style={{ marginTop: 4, fontSize: 12 }}>{res.toolCallMessage}</div>
                  )}
                </div>
              )}
            </div>
          );
        })
      )}

      {modalOpen && (
        <div className="modal-backdrop" onClick={() => setModalOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">{form.id ? '编辑中转站' : '新增中转站'}</h2>
            <form onSubmit={handleSave}>
              <div className="form-group">
                <label className="form-label">站点名称（方便自己识别）</label>
                <input
                  className="input"
                  required
                  placeholder="例如：主力 NewAPI、备用 Claude 站"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </div>

              <div className="form-group">
                <label className="form-label">接口协议类型</label>
                <select
                  className="select"
                  value={form.protocol}
                  onChange={(e) => setForm({ ...form, protocol: e.target.value as RelayProtocol })}
                >
                  <option value="gemini">Gemini 原生（推荐，支持工具格式自动修复）</option>
                  <option value="openai">OpenAI 兼容格式（自动转成 Gemini 给 Antigravity 用）</option>
                  <option value="claude">Claude / Anthropic 格式（自动转成 Gemini 给 Antigravity 用）</option>
                </select>
              </div>

              <div className="form-group">
                <label className="form-label">中转站根地址</label>
                <input
                  className="input mono"
                  required
                  placeholder="例如：https://api.example.com（不要填 127.0.0.1）"
                  value={form.baseUrl}
                  onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                />
                <div className="form-hint">通常只需填到域名即可，程序会自动补全接口路径</div>
              </div>

              <div className="form-group">
                <label className="form-label">API Key</label>
                <div className="row" style={{ flexWrap: 'nowrap' }}>
                  <input
                    className="input mono"
                    type={showKey ? 'text' : 'password'}
                    required
                    placeholder="sk-..."
                    value={form.apiKey}
                    onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setShowKey((s) => !s)}
                    title={showKey ? '隐藏密钥' : '显示密钥'}
                  >
                    {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                  <div className="form-hint">留空保留原 API Key，输入新值可覆盖。密钥仅保存在本机，所有请求日志会自动打码脱敏</div>
              </div>

              <div className="form-group">
                <label className="form-label">备注（可选）</label>
                <input
                  className="input"
                  placeholder="例如：按量计费、主力模型"
                  value={form.note}
                  onChange={(e) => setForm({ ...form, note: e.target.value })}
                />
              </div>

              <div className="row" style={{ justifyContent: 'flex-end', marginTop: 18 }}>
                <button type="button" className="btn" onClick={() => setModalOpen(false)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary">
                  保存
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
