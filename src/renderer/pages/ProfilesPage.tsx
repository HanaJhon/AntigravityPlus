import React, { useEffect, useState } from 'react';
import {
  Plus,
  CheckCircle2,
  Copy,
  Trash2,
  History,
  RotateCcw,
  FolderOpen,
  AlertTriangle,
  RefreshCw,
  Download,
} from 'lucide-react';
import type { AppSnapshot, ConfigBackupItem, Profile } from '../../shared/types';
import { OFFICIAL_PROFILE_ID } from '../../shared/types';
import { formatRealModeLabel } from '../utils/format';

interface Props {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
  onOpenImport: () => void;
}

export default function ProfilesPage({ snapshot, onRefresh, onToast, onOpenImport }: Props) {
  const [backups, setBackups] = useState<ConfigBackupItem[]>([]);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newRelayId, setNewRelayId] = useState(snapshot.data.relays[0]?.id || '');
  const { realConfig } = snapshot;
  const activeProfile = snapshot.data.profiles.find((p) => p.id === snapshot.data.activeProfileId);
  const activeIsOfficial =
    !activeProfile || activeProfile.id === OFFICIAL_PROFILE_ID || Boolean(activeProfile.isBuiltinOfficial);
  const canApplyActive = Boolean(
    activeProfile && (activeIsOfficial || activeProfile.models.some((m) => m.enabled && m.modelId.trim()))
  );

  const loadBackups = async () => {
    const list = await window.antigravityApi.listBackups();
    setBackups(list);
  };

  useEffect(() => {
    loadBackups();
  }, [snapshot.data.activeProfileId]);

  const handleApply = async (p: Profile) => {
    try {
      await window.antigravityApi.applyProfile(p.id);
      onToast(`已应用情景方案「${p.name}」（原配置已自动备份，重启 Antigravity 后生效）`);
      await onRefresh();
      await loadBackups();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSyncFromReal = async (p: Profile) => {
    try {
      const res = await window.antigravityApi.syncModelsFromReal(p.id);
      const count = res.profile.models.filter((m) => m.enabled).length;
      onToast(`已把真实配置里的 ${count} 个模型同步到方案「${p.name}」（已保留原有分流绑定）`);
      await onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await window.antigravityApi.upsertProfile({
        name: newName.trim(),
        description: newDesc.trim() || undefined,
        defaultRelayId: newRelayId || undefined,
        models: [],
      });
      setCreating(false);
      setNewName('');
      setNewDesc('');
      onToast('已新建情景方案，请前往「模型与分流」勾选模型');
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDuplicate = async (p: Profile) => {
    await window.antigravityApi.upsertProfile({
      name: `${p.name} - 副本`,
      description: p.description,
      defaultRelayId: p.defaultRelayId,
      defaultModelId: p.defaultModelId,
      models: structuredClone(p.models),
    });
    onToast(`已复制方案「${p.name}」`);
    await onRefresh();
  };

  const handleDelete = async (p: Profile) => {
    if (!window.confirm(`确定删除情景方案「${p.name}」吗？`)) return;
    await window.antigravityApi.deleteProfile(p.id);
    onToast(`已删除方案「${p.name}」`);
    await onRefresh();
  };

  const handleRestore = async (item: ConfigBackupItem) => {
    if (!window.confirm(`确定将 Antigravity 配置还原到备份「${item.filename}」吗？（还原前也会自动留存一份当前配置备份）`)) {
      return;
    }
    try {
      await window.antigravityApi.restoreBackup(item.filename);
      onToast(`已成功还原备份：${item.filename}`);
      await onRefresh();
      await loadBackups();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">情景方案与配置备份</h1>
          <p className="page-desc">
            一键在「官方原版」和多套中转站组合之间切换；每次切换自动时间戳备份，随时无损还原
          </p>
        </div>
        <div className="row">
          <button className="btn" onClick={onOpenImport}>
            导入现有配置
          </button>
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus size={15} />
            新建情景方案
          </button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-title">
          <span className="row" style={{ gap: 8 }}>
            <span>Antigravity 真实配置状态</span>
            <span className={`badge ${realConfig.aligned ? 'badge-green' : 'badge-amber'}`}>
              {realConfig.aligned ? '已对齐' : '未对齐'}
            </span>
          </span>
          <span className="badge badge-blue">{formatRealModeLabel(realConfig)}</span>
        </div>
        <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: realConfig.aligned ? 0 : 10 }}>
          配置文件：<span className="mono">{realConfig.configPath}</span>
          {realConfig.configExists && (
            <>
              {' · '}默认模型：<span className="mono">{realConfig.defaultModelId || '未设置'}</span>
              {' · '}模型数：{realConfig.modelIds.length} 个
            </>
          )}
        </div>
        {!realConfig.aligned && (
          <div className="alert alert-warn" style={{ marginBottom: 0 }}>
            <div className="row" style={{ gap: 6, fontWeight: 600, marginBottom: 6 }}>
              <AlertTriangle size={15} />
              检测到真实配置与当前选中方案不一致：
            </div>
            <ul style={{ margin: '0 0 10px 18px', padding: 0, fontSize: 13 }}>
              {realConfig.mismatchReasons.map((reason, idx) => (
                <li key={idx} style={{ marginBottom: 2 }}>
                  {reason}
                </li>
              ))}
            </ul>
            <div className="row">
              <button className="btn btn-sm" onClick={onOpenImport}>
                <Download size={13} />
                把真实配置导入成新方案
              </button>
              {activeProfile && canApplyActive && (
                <button className="btn btn-primary btn-sm" onClick={() => handleApply(activeProfile)}>
                  <CheckCircle2 size={13} />
                  将当前方案立即应用并对齐
                </button>
              )}
              {!activeIsOfficial && activeProfile && realConfig.modelIds.length > 0 && (
                <button className="btn btn-sm" onClick={() => handleSyncFromReal(activeProfile)}>
                  <RefreshCw size={13} />
                  把真实模型列表同步回本方案
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="grid-2" style={{ marginBottom: 20 }}>
        {snapshot.data.profiles.map((p) => {
          const isActive = p.id === snapshot.data.activeProfileId;
          const isOfficial = p.id === OFFICIAL_PROFILE_ID || p.isBuiltinOfficial;
          const enabledCount = p.models.filter((m) => m.enabled).length;
          const activeAligned = isActive && realConfig.aligned;
          return (
            <div className="card" key={p.id} style={{ marginBottom: 0 }}>
              <div className="card-title">
                <div className="row">
                  <span>{p.name}</span>
                  {isOfficial && <span className="badge badge-gray">内置</span>}
                  {isActive && (
                    <span className={`badge ${realConfig.aligned ? 'badge-green' : 'badge-amber'}`}>
                      {realConfig.aligned ? '当前使用中' : '当前选中·未对齐'}
                    </span>
                  )}
                </div>
                <div className="row">
                  <button
                    className={`btn btn-sm ${activeAligned ? '' : 'btn-primary'}`}
                    disabled={activeAligned}
                    onClick={() => handleApply(p)}
                  >
                    <CheckCircle2 size={13} />
                    {activeAligned ? '已对齐' : isActive ? '重新应用并对齐' : '切换并应用'}
                  </button>
                  {!isOfficial && (
                    <>
                      {realConfig.modelIds.length > 0 && (
                        <button
                          className="btn btn-sm"
                          onClick={() => handleSyncFromReal(p)}
                          title="把真实 config.json 中的模型列表无损同步到此方案"
                        >
                          <RefreshCw size={13} />
                          同步真实模型
                        </button>
                      )}
                      <button className="btn btn-sm" onClick={() => handleDuplicate(p)} title="复制方案">
                        <Copy size={13} />
                      </button>
                      <button className="btn btn-sm btn-danger" onClick={() => handleDelete(p)} title="删除方案">
                        <Trash2 size={13} />
                      </button>
                    </>
                  )}
                </div>
              </div>
              <p className="page-desc" style={{ marginBottom: 8 }}>
                {p.description || (isOfficial ? '关闭本地代理网关，恢复官方直连' : '自定义中转站情景方案')}
              </p>
              {!isOfficial && (
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  已启用模型：{enabledCount} 个 · 默认模型：
                  <span className="mono">{p.defaultModelId || '未设置'}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="card">
        <div className="card-title">
          <span className="row">
            <History size={16} />
            配置自动备份记录（共 {backups.length} 份）
          </span>
          <button
            className="btn btn-sm"
            onClick={() => window.antigravityApi.openPathInExplorer(snapshot.backupDir)}
          >
            <FolderOpen size={13} />
            打开备份文件夹
          </button>
        </div>

        {backups.length === 0 ? (
          <div className="empty-state" style={{ padding: 20 }}>
            暂无备份记录。每次切换方案时都会自动为您生成带时间戳的备份。
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>备份文件名</th>
                <th>备份时间</th>
                <th>大小</th>
                <th style={{ width: 110 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {backups.slice(0, 15).map((b) => (
                <tr key={b.filename}>
                  <td className="mono">{b.filename}</td>
                  <td>{new Date(b.createdAt).toLocaleString()}</td>
                  <td>{(b.sizeBytes / 1024).toFixed(1)} KB</td>
                  <td>
                    <button className="btn btn-sm" onClick={() => handleRestore(b)}>
                      <RotateCcw size={12} />
                      一键还原
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {creating && (
        <div className="modal-backdrop" onClick={() => setCreating(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">新建情景方案</h2>
            <form onSubmit={handleCreate}>
              <div className="form-group">
                <label className="form-label">方案名称</label>
                <input
                  className="input"
                  required
                  placeholder="例如：主力方案、写代码专用、备用方案"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label className="form-label">默认中转站</label>
                <select
                  className="select"
                  value={newRelayId}
                  onChange={(e) => setNewRelayId(e.target.value)}
                >
                  <option value="">稍后再选</option>
                  {snapshot.data.relays.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.protocol})
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">说明（可选）</label>
                <input
                  className="input"
                  placeholder="简单记录这套方案的用途"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                />
              </div>
              <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
                <button type="button" className="btn" onClick={() => setCreating(false)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary">
                  创建
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
