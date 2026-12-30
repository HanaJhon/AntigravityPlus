import React, { useEffect, useState } from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import type { AppSnapshot, RequestLogEntry, RequestSource, UsageSummary } from '../../shared/types';
import { thinkingLevelLabel } from '../../shared/thinkingCatalog';

interface Props {
  snapshot: AppSnapshot;
  usage: UsageSummary | null;
  onRefreshUsage: () => Promise<void>;
  onToast: (msg: string) => void;
}

function fmtNum(n: number): string {
  return n.toLocaleString();
}

function renderSourceBadge(source?: RequestSource) {
  switch (source) {
    case 'subagent:self':
      return <span className="badge badge-blue">子智能体·通用</span>;
    case 'subagent:research':
      return <span className="badge badge-amber">子智能体·调研</span>;
    case 'subagent:browser':
      return <span className="badge badge-green">子智能体·浏览器</span>;
    case 'subagent:default':
      return <span className="badge badge-blue">子智能体</span>;
    case 'image':
      return <span className="badge badge-amber">生图</span>;
    default:
      return <span className="badge badge-gray">主对话</span>;
  }
}

export default function LogsPage({ snapshot, usage, onRefreshUsage, onToast }: Props) {
  const [logs, setLogs] = useState<RequestLogEntry[]>([]);
  const [relayFilter, setRelayFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'ok' | 'error'>('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'main' | 'subagent' | 'image'>('all');
  const [modelFilter, setModelFilter] = useState('');

  const loadLogs = async () => {
    const items = await window.antigravityApi.getLogs({
      relayId: relayFilter || undefined,
      modelId: modelFilter || undefined,
      status: statusFilter,
      requestSource: sourceFilter,
      limit: 200,
    });
    setLogs(items);
  };

  useEffect(() => {
    loadLogs();
  }, [relayFilter, statusFilter, sourceFilter, modelFilter]);

  const handleRefresh = async () => {
    await Promise.all([loadLogs(), onRefreshUsage()]);
    onToast('已刷新日志与用量统计');
  };

  const handleClear = async () => {
    if (!window.confirm('确定清空所有本地请求日志与统计记录吗？此操作不可撤销。')) return;
    await window.antigravityApi.clearLogs();
    await Promise.all([loadLogs(), onRefreshUsage()]);
    onToast('已清空请求日志');
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">请求日志与用量统计</h1>
          <p className="page-desc">实时查看每次模型调用的状态、耗时与 Token 消耗（所有密钥已自动打码脱敏）</p>
        </div>
        <div className="row">
          <button className="btn" onClick={handleRefresh}>
            <RefreshCw size={14} />
            刷新
          </button>
          <button className="btn btn-danger" onClick={handleClear}>
            <Trash2 size={14} />
            清空日志
          </button>
        </div>
      </div>

      <div className="grid-4" style={{ marginBottom: 16 }}>
        <div className="stat-card">
          <div className="stat-label">今日请求次数</div>
          <div className="stat-value">{fmtNum(usage?.today.requests ?? 0)}</div>
          <div className="stat-sub">成功 {fmtNum(usage?.today.successRequests ?? 0)} 次</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">今日 Token 总量</div>
          <div className="stat-value">{fmtNum(usage?.today.totalTokens ?? 0)}</div>
          <div className="stat-sub">
            输入 {fmtNum(usage?.today.inputTokens ?? 0)} / 输出 {fmtNum(usage?.today.outputTokens ?? 0)}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">累计请求次数</div>
          <div className="stat-value">{fmtNum(usage?.total.requests ?? 0)}</div>
          <div className="stat-sub">成功 {fmtNum(usage?.total.successRequests ?? 0)} 次</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">累计 Token 总量</div>
          <div className="stat-value">{fmtNum(usage?.total.totalTokens ?? 0)}</div>
          <div className="stat-sub">
            输入 {fmtNum(usage?.total.inputTokens ?? 0)} / 输出 {fmtNum(usage?.total.outputTokens ?? 0)}
          </div>
        </div>
      </div>

      {usage && (usage.byRelayTotal.length > 0 || usage.byModelTotal.length > 0) && (
        <div className="grid-2" style={{ marginBottom: 16 }}>
          <div className="card" style={{ marginBottom: 0 }}>
            <div className="card-title">按中转站累计统计</div>
            <table className="table">
              <thead>
                <tr>
                  <th>中转站</th>
                  <th>请求</th>
                  <th>总 Token</th>
                </tr>
              </thead>
              <tbody>
                {usage.byRelayTotal.slice(0, 6).map((b) => (
                  <tr key={b.key}>
                    <td>{b.label}</td>
                    <td>{b.requests}</td>
                    <td className="mono">{fmtNum(b.totalTokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card" style={{ marginBottom: 0 }}>
            <div className="card-title">按模型累计统计</div>
            <table className="table">
              <thead>
                <tr>
                  <th>模型</th>
                  <th>请求</th>
                  <th>总 Token</th>
                </tr>
              </thead>
              <tbody>
                {usage.byModelTotal.slice(0, 6).map((b) => (
                  <tr key={b.key}>
                    <td className="mono">{b.label}</td>
                    <td>{b.requests}</td>
                    <td className="mono">{fmtNum(b.totalTokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card">
        <div className="row" style={{ marginBottom: 12 }}>
          <select
            className="select"
            style={{ width: 180 }}
            value={relayFilter}
            onChange={(e) => setRelayFilter(e.target.value)}
          >
            <option value="">全部中转站</option>
            {snapshot.data.relays.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>

          <select
            className="select"
            style={{ width: 140 }}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | 'ok' | 'error')}
          >
            <option value="all">全部状态</option>
            <option value="ok">仅成功</option>
            <option value="error">仅失败</option>
          </select>

          <select
            className="select"
            style={{ width: 140 }}
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as 'all' | 'main' | 'subagent' | 'image')}
          >
            <option value="all">全部来源</option>
            <option value="main">主对话</option>
            <option value="subagent">子智能体</option>
            <option value="image">生图</option>
          </select>

          <input
            className="input mono"
            style={{ width: 220 }}
            placeholder="按模型名精确筛选..."
            value={modelFilter}
            onChange={(e) => setModelFilter(e.target.value)}
          />
        </div>

        {logs.length === 0 ? (
          <div className="empty-state">暂无匹配的请求记录</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>来源</th>
                  <th>模型</th>
                  <th>中转站 / 协议</th>
                  <th>状态</th>
                  <th>耗时</th>
                  <th>Token (入/出)</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((item) => (
                  <tr key={item.id}>
                    <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                      {new Date(item.timestamp).toLocaleTimeString()}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {renderSourceBadge(item.requestSource)}
                    </td>
                    <td className="mono">
                      {item.upstreamModelId && item.upstreamModelId !== item.modelId ? (
                        <span>
                          {item.modelId}{' '}
                          <span style={{ color: 'var(--text-muted)' }}>→</span>{' '}
                          <strong>{item.upstreamModelId}</strong>
                        </span>
                      ) : (
                        item.modelId
                      )}
                    </td>
                    <td>
                      {item.thinkingLevel && <span className="badge badge-blue" style={{ marginLeft: 4 }}>思考: {thinkingLevelLabel(item.thinkingLevel)}</span>}
                    </td>
                    <td>
                      <span className={`badge ${item.ok ? 'badge-green' : 'badge-red'}`}>
                        {item.statusCode}
                      </span>
                      {item.retried && (
                        <span className="badge badge-amber" style={{ marginLeft: 4 }}>
                          重试1次
                        </span>
                      )}
                    </td>
                    <td className="mono">{item.durationMs}ms</td>
                    <td className="mono">
                      {item.inputTokens}/{item.outputTokens}
                    </td>
                    <td style={{ maxWidth: 260, fontSize: 12, color: 'var(--text-muted)' }}>
                      {item.errorMessage || (item.stream ? '流式成功' : '非流式成功')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
