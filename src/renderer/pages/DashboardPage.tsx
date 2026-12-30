import React, { useState } from 'react';
import {
  Play,
  RotateCw,
  Square,
  Download,
  ShieldCheck,
  AlertTriangle,
  RefreshCw,
  CheckCircle2,
} from 'lucide-react';
import type { AppSnapshot, UsageSummary } from '../../shared/types';
import { OFFICIAL_PROFILE_ID } from '../../shared/types';
import { formatRealModeLabel } from '../utils/format';

interface Props {
  snapshot: AppSnapshot;
  usage: UsageSummary | null;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
  onOpenImport: () => void;
  onNavigate: (tab: string) => void;
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export default function DashboardPage({
  snapshot,
  usage,
  onRefresh,
  onToast,
  onOpenImport,
  onNavigate,
}: Props) {
  const [busy, setBusy] = useState(false);
  const { proxyStatus, data, antigravityExists, realConfig } = snapshot;

  const activeProfile = data.profiles.find((p) => p.id === data.activeProfileId);
  const isOfficial = !activeProfile || activeProfile.id === OFFICIAL_PROFILE_ID || Boolean(activeProfile.isBuiltinOfficial);
  const canApplyActive = Boolean(
    activeProfile && (isOfficial || activeProfile.models.some((m) => m.enabled && m.modelId.trim()))
  );
  const todayReq = usage?.today.requests ?? 0;
  const todayOk = usage?.today.successRequests ?? 0;
  const successRate = todayReq > 0 ? `${Math.round((todayOk / todayReq) * 100)}%` : '--';

  const handleToggleProxy = async () => {
    setBusy(true);
    try {
      if (proxyStatus.running) {
        await window.antigravityApi.stopProxy();
        onToast('本地代理已停止');
      } else {
        await window.antigravityApi.startProxy();
        onToast(`本地代理已启动（${proxyStatus.listenUrl}）`);
      }
      await onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyProfile = async (profileId: string) => {
    setBusy(true);
    try {
      const res = await window.antigravityApi.applyProfile(profileId);
      const name = res.snapshot.data.profiles.find((p) => p.id === profileId)?.name || '';
      onToast(`已应用「${name}」并写入 Antigravity 配置（切换前已自动备份原配置，重启 Antigravity 后生效）`);
      await onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSyncModelsFromReal = async () => {
    if (!activeProfile || isOfficial) return;
    setBusy(true);
    try {
      const res = await window.antigravityApi.syncModelsFromReal(activeProfile.id);
      const count = res.profile.models.filter((m) => m.enabled).length;
      onToast(`已从真实配置同步 ${count} 个模型到方案「${res.profile.name}」（已保留原有分流绑定）`);
      await onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleLaunch = async () => {
    setBusy(true);
    try {
      await window.antigravityApi.launchAntigravity();
      onToast('已启动 Antigravity');
      await onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRestart = async () => {
    if (!window.confirm('将关闭当前正在运行的 Antigravity 并重新启动，确保新方案立即生效。确定继续吗？')) {
      return;
    }
    setBusy(true);
    try {
      await window.antigravityApi.restartAntigravity();
      onToast('已重新启动 Antigravity');
      await onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">首页总览</h1>
          <p className="page-desc">一站式管理 Antigravity 本地兼容代理、中转站分流与情景方案</p>
        </div>
        <div className="row">
          <button className="btn" onClick={onOpenImport}>
            <Download size={15} />
            导入现有配置
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={handleLaunch}>
            <Play size={15} />
            一键启动 Antigravity
          </button>
          <button className="btn" disabled={busy} onClick={handleRestart}>
            <RotateCw size={15} />
            重启生效
          </button>
        </div>
      </div>

      {proxyStatus.error && (
        <div className="alert alert-error">
          <AlertTriangle size={15} style={{ verticalAlign: -3, marginRight: 6 }} />
          代理启动遇到问题：{proxyStatus.error}
        </div>
      )}

      {!antigravityExists && (
        <div className="alert alert-warn">
          暂未在默认路径找到 Antigravity.exe，请前往「设置」手动选择程序位置。
        </div>
      )}

      {!realConfig.aligned && (
        <div className="alert alert-warn">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <span className="row" style={{ gap: 6, fontWeight: 700 }}>
              <AlertTriangle size={16} />
              Antigravity 真实配置与当前方案未对齐
            </span>
            <span className="badge badge-amber">真实状态：{formatRealModeLabel(realConfig)}</span>
          </div>
          <ul style={{ margin: '0 0 10px 18px', padding: 0, fontSize: 13 }}>
            {realConfig.mismatchReasons.map((reason, idx) => (
              <li key={idx} style={{ marginBottom: 3 }}>
                {reason}
              </li>
            ))}
          </ul>
          <div className="row">
            <button className="btn btn-sm" disabled={busy} onClick={onOpenImport}>
              <Download size={13} />
              把真实配置导入成新方案
            </button>
            {activeProfile && canApplyActive && (
              <button
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() => handleApplyProfile(activeProfile.id)}
              >
                <CheckCircle2 size={13} />
                将当前方案立即应用并对齐
              </button>
            )}
            {!isOfficial && activeProfile && realConfig.modelIds.length > 0 && (
              <button className="btn btn-sm" disabled={busy} onClick={handleSyncModelsFromReal}>
                <RefreshCw size={13} />
                把真实模型列表同步回本方案
              </button>
            )}
          </div>
        </div>
      )}

      {data.relays.length === 0 && (
        <div className="alert alert-info row" style={{ justifyContent: 'space-between' }}>
          <span>
            第一次使用？你可以直接点击右侧按钮，一键读取现有的 Antigravity 配置，或者去「中转站」手动添加站点。
          </span>
          <div className="row">
            <button className="btn btn-primary btn-sm" onClick={onOpenImport}>
              一键导入现有配置
            </button>
            <button className="btn btn-sm" onClick={() => onNavigate('relays')}>
              去添加中转站
            </button>
          </div>
        </div>
      )}

      <div className="grid-4" style={{ marginBottom: 16 }}>
        <div className="stat-card">
          <div className="stat-label">本地兼容代理</div>
          <div className="stat-value" style={{ fontSize: 18, display: 'flex', alignItems: 'center' }}>
            <span className={`status-dot ${proxyStatus.running ? 'on' : 'off'}`} />
            {proxyStatus.running ? '运行中' : '已停止'}
          </div>
          <div className="stat-sub mono">{proxyStatus.listenUrl}</div>
        </div>

        <div className="stat-card">
          <div className="stat-label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>当前方案 / 真实配置</span>
            <span className={`badge ${realConfig.aligned ? 'badge-green' : 'badge-amber'}`}>
              {realConfig.aligned ? '已对齐' : '未对齐'}
            </span>
          </div>
          <div className="stat-value" style={{ fontSize: 17 }}>
            {activeProfile?.name || '官方原版'}
          </div>
          <div className="stat-sub">
            真实：{formatRealModeLabel(realConfig)}
            {realConfig.configExists && (
              <>
                {' · '}
                {realConfig.modelIds.length} 个模型
                {realConfig.defaultModelId ? ` · 默认 ${realConfig.defaultModelId}` : ''}
              </>
            )}
          </div>
        </div>

        <div className="stat-card">
          <div className="stat-label">今日请求 / 成功率</div>
          <div className="stat-value">{todayReq}</div>
          <div className="stat-sub">成功率 {successRate} · 累计 {usage?.total.requests ?? 0} 次</div>
        </div>

        <div className="stat-card">
          <div className="stat-label">今日消耗 Token</div>
          <div className="stat-value">{fmtNum(usage?.today.totalTokens ?? 0)}</div>
          <div className="stat-sub">
            输入 {fmtNum(usage?.today.inputTokens ?? 0)} / 输出 {fmtNum(usage?.today.outputTokens ?? 0)}
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-title">
            <span>本地代理控制</span>
            <span className={`badge ${proxyStatus.running ? 'badge-green' : 'badge-gray'}`}>
              {proxyStatus.running ? '正在监听本机' : '未运行'}
            </span>
          </div>
          <p className="page-desc" style={{ marginBottom: 14 }}>
            仅监听本机 <span className="mono">127.0.0.1</span>，自动完成工具格式修复、OpenAI/Claude 协议转换与单次断连重试。
          </p>
          <div className="row">
            <button
              className={`btn ${proxyStatus.running ? '' : 'btn-primary'}`}
              disabled={busy}
              onClick={handleToggleProxy}
            >
              {proxyStatus.running ? <Square size={14} /> : <Play size={14} />}
              {proxyStatus.running ? '停止代理' : '启动代理'}
            </button>
            <button className="btn" onClick={() => onNavigate('logs')}>
              查看请求日志
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-title">
            <span>快速切换情景方案</span>
            <span className="badge badge-blue">
              <ShieldCheck size={12} />
              切换前自动备份
            </span>
          </div>
          <p className="page-desc" style={{ marginBottom: 12 }}>
            只修改 gateway 与 models 字段，绝不动插件、界面偏好等个人设置。
          </p>
          <div className="row">
            {data.profiles.map((p) => {
              const active = p.id === data.activeProfileId;
              const disabled = busy || (active && realConfig.aligned);
              return (
                <button
                  key={p.id}
                  className={`btn ${active ? 'btn-primary' : ''}`}
                  disabled={disabled}
                  onClick={() => handleApplyProfile(p.id)}
                >
                  {p.name}
                  {active ? (realConfig.aligned ? '（当前·已对齐）' : '（当前·重新应用）') : ''}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
