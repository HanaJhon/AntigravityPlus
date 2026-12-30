import React, { useState } from 'react';
import { FolderOpen, Save } from 'lucide-react';
import type { AppSnapshot } from '../../shared/types';

interface Props {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
}

export default function SettingsPage({ snapshot, onRefresh, onToast }: Props) {
  const s = snapshot.data.settings;
  const [proxyPort, setProxyPort] = useState(String(s.proxyPort));
  const [autoStartProxy, setAutoStartProxy] = useState(s.autoStartProxy);
  const [minimizeToTrayOnClose, setMinimizeToTrayOnClose] = useState(s.minimizeToTrayOnClose);
  const [antigravityExePath, setAntigravityExePath] = useState(s.antigravityExePath);
  const [theme, setTheme] = useState<'light' | 'dark'>(s.theme);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await window.antigravityApi.updateSettings({
        proxyPort: Number(proxyPort),
        autoStartProxy,
        minimizeToTrayOnClose,
        antigravityExePath: antigravityExePath.trim(),
        theme,
      });
      onToast('设置已保存（如修改了端口，请重新在「情景方案」应用当前方案）');
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBrowse = async () => {
    const picked = await window.antigravityApi.browseAntigravityExe();
    if (picked) setAntigravityExePath(picked);
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">应用设置</h1>
          <p className="page-desc">调整本地代理端口、Antigravity 程序路径与托盘常驻行为</p>
        </div>
      </div>

      <form className="card" onSubmit={handleSave}>
        <div className="form-group">
          <label className="form-label">本地兼容代理端口（仅监听 127.0.0.1）</label>
          <input
            className="input mono"
            style={{ maxWidth: 200 }}
            type="number"
            min={1024}
            max={65535}
            value={proxyPort}
            onChange={(e) => setProxyPort(e.target.value)}
          />
          <div className="form-hint">默认 17778，避免与旧脚本的 17777 端口冲突；更改后如正在运行会自动重启代理</div>
        </div>

        <div className="form-group">
          <label className="form-label">Antigravity.exe 路径</label>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <input
              className="input mono"
              value={antigravityExePath}
              onChange={(e) => setAntigravityExePath(e.target.value)}
            />
            <button type="button" className="btn" style={{ flexShrink: 0 }} onClick={handleBrowse}>
              浏览...
            </button>
          </div>
          <div className="form-hint">
            状态：{snapshot.antigravityExists ? '已找到程序文件' : '当前路径未找到文件，请重新选择'}
          </div>
        </div>

        <div className="form-group">
          <label className="form-label">界面外观</label>
          <select
            className="select"
            style={{ maxWidth: 200 }}
            value={theme}
            onChange={(e) => setTheme(e.target.value as 'light' | 'dark')}
          >
            <option value="light">浅色清爽主题</option>
            <option value="dark">深色护眼主题</option>
          </select>
        </div>

        <div className="form-group">
          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={autoStartProxy}
              onChange={(e) => setAutoStartProxy(e.target.checked)}
            />
            <span>打开 Antigravity++ 时自动启动本地代理</span>
          </label>
        </div>

        <div className="form-group">
          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={minimizeToTrayOnClose}
              onChange={(e) => setMinimizeToTrayOnClose(e.target.checked)}
            />
            <span>点击窗口关闭按钮时隐藏到右下角系统托盘（保持后台代理不断开）</span>
          </label>
        </div>

        <button type="submit" className="btn btn-primary">
          <Save size={14} />
          保存设置
        </button>
      </form>

      <div className="card">
        <div className="card-title">本机文件位置（只读查看）</div>
        <div className="form-group">
          <div className="form-label">Antigravity 配置文件</div>
          <div className="mono" style={{ color: 'var(--text-muted)' }}>
            {snapshot.configPath}
          </div>
        </div>
        <div className="form-group">
          <div className="form-label">配置自动备份目录</div>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="mono" style={{ color: 'var(--text-muted)' }}>
              {snapshot.backupDir}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => window.antigravityApi.openPathInExplorer(snapshot.backupDir)}
            >
              <FolderOpen size={13} />
              打开目录
            </button>
          </div>
        </div>
        <div className="form-group" style={{ marginBottom: 0 }}>
          <div className="form-label">Antigravity++ 数据与日志目录</div>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="mono" style={{ color: 'var(--text-muted)' }}>
              {snapshot.dataDir}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => window.antigravityApi.openPathInExplorer(snapshot.dataDir)}
            >
              <FolderOpen size={13} />
              打开目录
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
