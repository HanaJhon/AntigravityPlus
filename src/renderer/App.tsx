import React, { useCallback, useEffect, useState } from 'react';
import appLogoUrl from '../../assets/logo.svg';
import {
  LayoutDashboard,
  Server,
  Cpu,
  Bot,
  Image as ImageIcon,
  Layers,
  ScrollText,
  Settings,
} from 'lucide-react';
import type { AppSnapshot, UsageSummary } from '../shared/types';
import DashboardPage from './pages/DashboardPage';
import RelaysPage from './pages/RelaysPage';
import ModelsPage from './pages/ModelsPage';
import SubagentsPage from './pages/SubagentsPage';
import ImageGenPage from './pages/ImageGenPage';
import ProfilesPage from './pages/ProfilesPage';
import LogsPage from './pages/LogsPage';
import SettingsPage from './pages/SettingsPage';
import ImportModal from './components/ImportModal';

type TabKey = 'dashboard' | 'relays' | 'models' | 'subagents' | 'imageGen' | 'profiles' | 'logs' | 'settings';

const NAV_ITEMS: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = [
  { key: 'dashboard', label: '首页总览', icon: <LayoutDashboard size={17} /> },
  { key: 'relays', label: '中转站', icon: <Server size={17} /> },
  { key: 'models', label: '模型与分流', icon: <Cpu size={17} /> },
  { key: 'subagents', label: '子智能体', icon: <Bot size={17} /> },
  { key: 'imageGen', label: '生图设置', icon: <ImageIcon size={17} /> },
  { key: 'profiles', label: '情景方案', icon: <Layers size={17} /> },
  { key: 'logs', label: '日志与用量', icon: <ScrollText size={17} /> },
  { key: 'settings', label: '设置', icon: <Settings size={17} /> },
];

export default function App() {
  const [tab, setTab] = useState<TabKey>('dashboard');
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [focusProfileId, setFocusProfileId] = useState<string | undefined>(undefined);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const refreshUsage = useCallback(async () => {
    try {
      const u = await window.antigravityApi.getUsageSummary();
      setUsage(u);
    } catch {
      // ignore
    }
  }, []);

  const refreshAll = useCallback(async () => {
    const snap = await window.antigravityApi.getSnapshot();
    setSnapshot(snap);
    document.documentElement.setAttribute('data-theme', snap.data.settings.theme || 'light');
    await refreshUsage();
  }, [refreshUsage]);

  useEffect(() => {
    refreshAll().catch((err) => {
      showToast(`初始化加载失败：${err instanceof Error ? err.message : String(err)}`);
    });
    const interval = setInterval(() => {
      refreshUsage();
    }, 8000);
    return () => clearInterval(interval);
  }, [refreshAll, refreshUsage, showToast]);

  if (!snapshot) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh' }}>
        正在加载 Antigravity++...
      </div>
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-logo" src={appLogoUrl} alt="Antigravity++" />
          <div>
            <div className="brand-title">Antigravity++</div>
            <div className="brand-sub">中转站桌面管家</div>
          </div>
        </div>

        <nav className="nav-list">
          {NAV_ITEMS.map((item) => {
            const showUnalignedDot =
              !snapshot.realConfig.aligned && (item.key === 'dashboard' || item.key === 'profiles');
            return (
              <button
                key={item.key}
                className={`nav-item ${tab === item.key ? 'active' : ''}`}
                onClick={() => setTab(item.key)}
              >
                {item.icon}
                <span style={{ flex: 1 }}>{item.label}</span>
                {showUnalignedDot && (
                  <span
                    className="status-dot warn"
                    style={{ marginRight: 0 }}
                    title="Antigravity 真实配置与当前方案尚未对齐"
                  />
                )}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div>
            <span className={`status-dot ${snapshot.proxyStatus.running ? 'on' : 'off'}`} />
            {snapshot.proxyStatus.running ? `代理运行中 :${snapshot.proxyStatus.port}` : '代理未启动'}
          </div>
          <div style={{ marginTop: 4, fontSize: 11, display: 'flex', alignItems: 'center', gap: 6 }}>
            <span>方案：{snapshot.proxyStatus.activeProfileName}</span>
            {!snapshot.realConfig.aligned && (
              <span className="badge badge-amber" style={{ padding: '0 5px', fontSize: 10 }}>
                未对齐
              </span>
            )}
          </div>
        </div>
      </aside>

      <main className="main-content">
        {tab === 'dashboard' && (
          <DashboardPage
            snapshot={snapshot}
            usage={usage}
            onRefresh={refreshAll}
            onToast={showToast}
            onOpenImport={() => setImportOpen(true)}
            onNavigate={(next) => setTab(next as TabKey)}
          />
        )}
        {tab === 'relays' && (
          <RelaysPage
            snapshot={snapshot}
            onRefresh={refreshAll}
            onToast={showToast}
            onCreatedProfile={(profileId) => {
              setFocusProfileId(profileId);
              setTab('models');
            }}
          />
        )}
        {tab === 'models' && (
          <ModelsPage
            snapshot={snapshot}
            initialProfileId={focusProfileId}
            onRefresh={refreshAll}
            onToast={showToast}
          />
        )}
        {tab === 'subagents' && (
          <SubagentsPage
            snapshot={snapshot}
            onRefresh={refreshAll}
            onToast={showToast}
            onNavigate={(next) => setTab(next as TabKey)}
          />
        )}
        {tab === 'imageGen' && (
          <ImageGenPage snapshot={snapshot} onRefresh={refreshAll} onToast={showToast} />
        )}
        {tab === 'profiles' && (
          <ProfilesPage
            snapshot={snapshot}
            onRefresh={refreshAll}
            onToast={showToast}
            onOpenImport={() => setImportOpen(true)}
          />
        )}
        {tab === 'logs' && (
          <LogsPage
            snapshot={snapshot}
            usage={usage}
            onRefreshUsage={refreshUsage}
            onToast={showToast}
          />
        )}
        {tab === 'settings' && (
          <SettingsPage snapshot={snapshot} onRefresh={refreshAll} onToast={showToast} />
        )}
      </main>

      <ImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onSuccess={refreshAll}
        onToast={showToast}
      />

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
