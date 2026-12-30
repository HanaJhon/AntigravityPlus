import React, { useEffect, useState } from 'react';
import { Plus, RefreshCw, Save, Star, Trash2, CheckCircle2, Download } from 'lucide-react';
import type { AppSnapshot, Profile, ProfileModel } from '../../shared/types';
import { ANTIGRAVITY_CUSTOM_MODEL_LIMIT, getModelThinkingSpec, THINKING_LEVELS, thinkingLevelLabel } from '../../shared/thinkingCatalog';

interface Props {
  snapshot: AppSnapshot;
  initialProfileId?: string;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
}

export default function ModelsPage({ snapshot, initialProfileId, onRefresh, onToast }: Props) {
  const customProfiles = snapshot.data.profiles.filter((p) => !p.isBuiltinOfficial);
  const [selectedProfileId, setSelectedProfileId] = useState<string>(() => {
    if (initialProfileId && customProfiles.some((p) => p.id === initialProfileId)) {
      return initialProfileId;
    }
    const active = snapshot.data.profiles.find((p) => p.id === snapshot.data.activeProfileId);
    if (active && !active.isBuiltinOfficial) return active.id;
    return customProfiles[0]?.id || '';
  });

  const [draft, setDraft] = useState<Profile | null>(null);
  const [newModelId, setNewModelId] = useState('');
  const [pullRelayId, setPullRelayId] = useState('');
  const [pulling, setPulling] = useState(false);
  const [syncToReal, setSyncToReal] = useState(true);

  useEffect(() => {
    if (initialProfileId && customProfiles.some((p) => p.id === initialProfileId)) {
      setSelectedProfileId(initialProfileId);
    }
  }, [initialProfileId]);

  useEffect(() => {
    const target =
      customProfiles.find((p) => p.id === selectedProfileId) || customProfiles[0] || null;
    if (target) {
      setSelectedProfileId(target.id);
      setDraft(structuredClone(target));
    } else {
      setDraft(null);
    }
    if (!pullRelayId && snapshot.data.relays[0]) {
      setPullRelayId(snapshot.data.relays[0].id);
    }
  }, [snapshot.data.profiles, snapshot.data.relays, selectedProfileId]);

  const expandedCount = draft?.models.filter((m) => m.enabled).reduce((n, m) => n + Math.max(1, m.exposeThinkingLevels?.length || 0), 0) || 0;

  const isEditingActive = Boolean(draft && draft.id === snapshot.data.activeProfileId);

  const handleSave = async (applyAfter = false) => {
    if (!draft) return;
    try {
      if (applyAfter) {
        await window.antigravityApi.upsertProfile(draft, { syncToRealConfig: false });
        await window.antigravityApi.applyProfile(draft.id);
        onToast(`已保存并应用方案「${draft.name}」到 Antigravity 配置（重启后生效）`);
      } else {
        const res = await window.antigravityApi.upsertProfile(draft, {
          syncToRealConfig: isEditingActive && syncToReal,
        });
        if (res.syncedToReal) {
          onToast(`已保存方案「${draft.name}」，并已同步写入 Antigravity 配置（重启后生效）`);
        } else {
      onToast(`已保存方案「${draft.name}」；默认思考等级已免重启生效，客户端展开变体增删需重启 Antigravity`);
        }
      }
      await onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSyncFromReal = async () => {
    if (!draft) return;
    try {
      const res = await window.antigravityApi.syncModelsFromReal(draft.id);
      const count = res.profile.models.filter((m) => m.enabled).length;
      onToast(`已从真实配置同步 ${count} 个模型到「${res.profile.name}」（已保留原有分流绑定）`);
      await onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAddManualModel = () => {
    if (!draft) return;
    const id = newModelId.trim();
    if (!id) return;
    if (draft.models.some((m) => m.modelId === id)) {
      onToast('列表里已经有这个模型了');
      return;
    }
    const nextModels: ProfileModel[] = [
      ...draft.models,
      {
        modelId: id,
        enabled: true,
        relayId: draft.defaultRelayId || snapshot.data.relays[0]?.id,
        maxTokens: 1048576,
        maxOutputTokens: 65536,
        supportsImages: true,
      },
    ];
    setDraft({
      ...draft,
      defaultModelId: draft.defaultModelId || id,
      models: nextModels,
    });
    setNewModelId('');
  };

  const handlePullFromRelay = async () => {
    if (!draft || !pullRelayId) return;
    setPulling(true);
    try {
      const res = await window.antigravityApi.fetchRelayModels(pullRelayId);
      if (!res.ok) {
        onToast(res.message);
        return;
      }
      const existingSet = new Set(draft.models.map((m) => m.modelId));
      const added: ProfileModel[] = res.models
        .filter((id) => !existingSet.has(id))
        .map((id) => ({
          modelId: id,
          enabled: false, // 新拉取默认不全部勾选，避免界面过长，用户按需勾
          relayId: pullRelayId,
          maxTokens: 1048576,
          maxOutputTokens: 65536,
          supportsImages: true,
        }));
      setDraft({
        ...draft,
        models: [...draft.models, ...added],
      });
      onToast(`拉取完成：共 ${res.models.length} 个模型，新增 ${added.length} 个到候选列表`);
      await onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setPulling(false);
    }
  };

  const updateModel = (idx: number, patch: Partial<ProfileModel>) => {
    if (!draft) return;
    const next = [...draft.models];
    next[idx] = { ...next[idx], ...patch };
    setDraft({ ...draft, models: next });
  };

  const removeModel = (idx: number) => {
    if (!draft) return;
    const removed = draft.models[idx];
    const next = draft.models.filter((_, i) => i !== idx);
    setDraft({
      ...draft,
      defaultModelId: draft.defaultModelId === removed.modelId ? next[0]?.modelId : draft.defaultModelId,
      models: next,
    });
  };

  if (!draft) {
    return (
      <div>
        <div className="page-header">
          <div>
            <h1 className="page-title">模型与分流</h1>
            <p className="page-desc">决定 Antigravity 下拉列表里显示哪些模型，以及每个模型走哪家中转站</p>
          </div>
        </div>
        <div className="card empty-state">
          <p>当前还没有自定义情景方案（内置「官方原版」无需配置模型）。</p>
          <p>请先在「情景方案」新建一套方案，或点击首页的「导入现有配置」。</p>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">模型与分流</h1>
          <p className="page-desc">勾选要在 Antigravity 显示的模型，并为每个模型指定中转站（支持混搭分流）</p>
        </div>
        <div className="row">
          <select
            className="select"
            style={{ width: 200 }}
            value={selectedProfileId}
            onChange={(e) => setSelectedProfileId(e.target.value)}
          >
            {customProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                编辑方案：{p.name}
                {p.id === snapshot.data.activeProfileId ? '（使用中）' : ''}
              </option>
            ))}
          </select>
          <button className="btn" onClick={() => handleSave(false)}>
            <Save size={14} />
            {isEditingActive && syncToReal ? '保存并同步配置' : '仅保存'}
          </button>
          <button className="btn btn-primary" onClick={() => handleSave(true)}>
            <CheckCircle2 size={14} />
            保存并应用到 Antigravity
          </button>
        </div>
      </div>

      <div className="alert alert-info" style={{ marginBottom: 12 }}>将写入 Antigravity 模型列表：{expandedCount} / {ANTIGRAVITY_CUSTOM_MODEL_LIMIT} 条{expandedCount > ANTIGRAVITY_CUSTOM_MODEL_LIMIT && <strong style={{ color: '#b45309', marginLeft: 8 }}>已超过官方 32 条上限，请精简勾选等级</strong>}</div>

      {isEditingActive && (
        <div className="alert alert-info row" style={{ justifyContent: 'space-between' }}>
          <label className="row" style={{ cursor: 'pointer', fontWeight: 500 }}>
            <input
              type="checkbox"
              checked={syncToReal}
              onChange={(e) => setSyncToReal(e.target.checked)}
            />
            <span>保存当前生效方案时，自动同步写入 Antigravity 真实配置（写入前自动备份，重启后生效）</span>
          </label>
          <span className={`badge ${snapshot.realConfig.aligned ? 'badge-green' : 'badge-amber'}`}>
            {snapshot.realConfig.aligned ? '已与真实配置对齐' : '当前未对齐'}
          </span>
        </div>
      )}

      <div className="card">
        <div className="grid-2">
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">兜底默认中转站（模型未单独指定时走这里）</label>
            <select
              className="select"
              value={draft.defaultRelayId || ''}
              onChange={(e) => setDraft({ ...draft, defaultRelayId: e.target.value || undefined })}
            >
              <option value="">-- 请选择默认中转站 --</option>
              {snapshot.data.relays.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} ({r.protocol})
                </option>
              ))}
            </select>
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">从指定中转站一键拉取模型列表</label>
            <div className="row" style={{ flexWrap: 'nowrap' }}>
              <select
                className="select"
                value={pullRelayId}
                onChange={(e) => setPullRelayId(e.target.value)}
              >
                <option value="">选择中转站</option>
                {snapshot.data.relays.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              <button
                className="btn"
                style={{ flexShrink: 0 }}
                disabled={!pullRelayId || pulling}
                onClick={handlePullFromRelay}
              >
                <RefreshCw size={14} />
                {pulling ? '拉取中...' : '拉取'}
              </button>
            </div>
          </div>
        </div>

        <div className="row" style={{ marginTop: 14 }}>
          <input
            className="input mono"
            style={{ maxWidth: 320 }}
            placeholder="手动输入模型名，例如 gemini-2.5-pro 或 claude-sonnet-4-5"
            value={newModelId}
            onChange={(e) => setNewModelId(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddManualModel();
              }
            }}
          />
          <button className="btn" onClick={handleAddManualModel}>
            <Plus size={14} />
            手动添加模型
          </button>
          {snapshot.realConfig.modelIds.length > 0 && (
            <button
              className="btn"
              onClick={handleSyncFromReal}
              title="读取 Antigravity 真实 config.json 里的模型列表并无损合并到当前方案"
            >
              <Download size={14} />
              从真实配置同步模型（{snapshot.realConfig.modelIds.length}）
            </button>
          )}
          <span className="form-hint" style={{ marginTop: 0 }}>
            已勾选 {draft.models.filter((m) => m.enabled).length} / {draft.models.length} 个模型
          </span>
        </div>
      </div>

      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {draft.models.length === 0 ? (
          <div className="empty-state">暂无模型，请从上方拉取或手动添加</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 62 }}>显示</th>
                <th>Antigravity 模型名</th>
                <th style={{ width: 210 }}>分流中转站</th>
                <th style={{ width: 200 }}>上游映射名（可选）</th>
                <th style={{ width: 92 }}>默认模型</th>
                <th style={{ width: 64 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {draft.models.map((m, idx) => {
                const spec = getModelThinkingSpec(m.modelId);
                const levels = spec.supportedLevels;
                const exposed = m.exposeThinkingLevels || [];
                const isDefault = draft.defaultModelId === m.modelId;
                return (
                  <tr key={m.modelId}>
                    <td>
                      <input
                        type="checkbox"
                        checked={m.enabled}
                        onChange={(e) => updateModel(idx, { enabled: e.target.checked })}
                      />
                    </td>
                    <td className="mono">{m.modelId}<div style={{ marginTop: 8 }}><select className="select" value={m.thinkingLevel || ''} onChange={(e) => updateModel(idx, { thinkingLevel: e.target.value ? e.target.value as ProfileModel['thinkingLevel'] : undefined })}><option value="">跟随模型默认{spec.defaultLevel ? `（官方: ${thinkingLevelLabel(spec.defaultLevel)}）` : ''}</option>{levels.map((l) => <option key={l} value={l}>{thinkingLevelLabel(l)}</option>)}</select><div className="form-hint">展开到 Antigravity：{levels.map((l) => <button key={l} className={`btn btn-sm ${exposed.includes(l) ? 'btn-primary' : ''}`} style={{ margin: '3px 2px' }} onClick={() => updateModel(idx, { exposeThinkingLevels: exposed.includes(l) ? exposed.filter((x) => x !== l) : [...exposed, l] })}>{thinkingLevelLabel(l)}</button>)}<button className="btn btn-sm" onClick={() => updateModel(idx, { exposeThinkingLevels: [...levels] })}>全选</button><button className="btn btn-sm" onClick={() => updateModel(idx, { exposeThinkingLevels: [] })}>清空</button></div></div></td>
                    <td>
                      <select
                        className="select"
                        value={m.relayId || ''}
                        onChange={(e) => updateModel(idx, { relayId: e.target.value || undefined })}
                      >
                        <option value="">跟随方案默认站</option>
                        {snapshot.data.relays.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name} ({r.protocol})
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        className="input mono"
                        placeholder="留空则原样发送"
                        value={m.upstreamModelId || ''}
                        onChange={(e) => updateModel(idx, { upstreamModelId: e.target.value || undefined })}
                      />
                    </td>
                    <td>
                      <button
                        className={`btn btn-sm ${isDefault ? 'btn-primary' : ''}`}
                        onClick={() => setDraft({ ...draft, defaultModelId: m.modelId })}
                      >
                        <Star size={12} />
                        {isDefault ? '默认' : '设默认'}
                      </button>
                    </td>
                    <td>
                      <button className="btn btn-sm btn-danger" onClick={() => removeModel(idx)}>
                        <Trash2 size={12} />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
