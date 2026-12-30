import React, { useEffect, useState } from 'react';
import { ArrowRight, Bot, Save } from 'lucide-react';
import type {
  AppSnapshot,
  Relay,
  SubagentBuiltinRole,
  SubagentRoutingConfig,
  SubagentTargetConfig,
} from '../../shared/types';
import { getModelThinkingSpec, thinkingLevelLabel } from '../../shared/thinkingCatalog';

interface Props {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
  onNavigate: (tab: string) => void;
}

const ROLE_META: Array<{
  key: SubagentBuiltinRole;
  title: string;
  desc: string;
  badge: string;
}> = [
  {
    key: 'self',
    title: '通用 / 执行子智能体',
    desc: '如新建执行对话、独立验证对话、带读写文件和终端命令工具的子任务',
    badge: 'self',
  },
  {
    key: 'research',
    title: '调研子智能体',
    desc: '只读检索代码、查阅文档和搜索资料的子任务',
    badge: 'research',
  },
  {
    key: 'browser',
    title: '浏览器子智能体',
    desc: '操作内置浏览器打开网页、截图和交互测试的子任务',
    badge: 'browser',
  },
];

interface TargetEditorProps {
  idPrefix: string;
  target: SubagentTargetConfig;
  relays: Relay[];
  disabled?: boolean;
  fallbackLabel: string;
  onChange: (next: SubagentTargetConfig) => void;
}

function TargetEditor({
  idPrefix,
  target,
  relays,
  disabled,
  fallbackLabel,
  onChange,
}: TargetEditorProps) {
  const selectedRelay = relays.find((r) => r.id === target.relayId);
  const cachedModels = selectedRelay?.cachedModels || [];
  const datalistId = `${idPrefix}-models`;

  const relayMissing = target.enabled && Boolean(target.relayId) && !selectedRelay;
  const relayDisabled = target.enabled && Boolean(selectedRelay && !selectedRelay.enabled);

  return (
    <div>
      <div className="row" style={{ marginBottom: target.enabled ? 12 : 0 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: disabled ? 'not-allowed' : 'pointer' }}>
          <input
            type="checkbox"
            checked={target.enabled}
            disabled={disabled}
            onChange={(e) => {
              const checked = e.target.checked;
              const firstEnabledRelay = relays.find((r) => r.enabled);
              onChange({
                enabled: checked,
                relayId: target.relayId || (checked ? firstEnabledRelay?.id || '' : ''),
                model: target.model,
              });
            }}
          />
          <span style={{ fontWeight: 500 }}>
            {target.enabled ? '已启用单独指定中转站与模型' : fallbackLabel}
          </span>
        </label>
      </div>

      {target.enabled && (
        <div className="grid-2">
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">目标中转站</label>
            <select
              className="select"
              disabled={disabled}
              value={target.relayId}
              onChange={(e) => {
                const nextRelayId = e.target.value;
                const nextRelay = relays.find((r) => r.id === nextRelayId);
                const nextModel =
                  target.model || (nextRelay?.cachedModels && nextRelay.cachedModels[0]) || '';
                onChange({ ...target, relayId: nextRelayId, model: nextModel });
              }}
            >
              <option value="">请选择中转站...</option>
              {relays.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} ({r.protocol}){r.enabled ? '' : ' [已停用]'}
                </option>
              ))}
            </select>
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">目标模型名（可下拉选择或手动填写）</label>
            <input
              className="input mono"
              list={datalistId}
              disabled={disabled}
              placeholder="例如 claude-sonnet-4.6 / gpt-5.4 / gemini-2.5-flash"
              value={target.model}
              onChange={(e) => onChange({ ...target, model: e.target.value })}
            />
            <datalist id={datalistId}>
              {cachedModels.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
            <div className="form-hint">{cachedModels.length > 0 ? `已加载该中转站缓存的 ${cachedModels.length} 个模型，支持直接手填任意模型名` : '可直接手动填写模型名，或在「中转站」页先拉取模型列表'}</div>
            <div className="form-hint">思考等级 <select className="select" value={target.thinkingLevel || ''} onChange={(e) => onChange({ ...target, thinkingLevel: e.target.value ? e.target.value as SubagentTargetConfig['thinkingLevel'] : undefined })}><option value="">跟随模型默认</option>{getModelThinkingSpec(target.model).supportedLevels.map((l) => <option key={l} value={l}>{thinkingLevelLabel(l)}</option>)}</select></div>
          </div>
        </div>
      )}

      {relayMissing && (
        <div className="alert alert-warn" style={{ marginTop: 10, marginBottom: 0 }}>
          所选中转站已不存在，请重新选择；否则运行时会自动回退，不会中断对话。
        </div>
      )}
      {relayDisabled && (
        <div className="alert alert-warn" style={{ marginTop: 10, marginBottom: 0 }}>
          中转站「{selectedRelay?.name}」当前处于停用状态，运行时会自动回退到默认子智能体或主对话。
        </div>
      )}
    </div>
  );
}

export default function SubagentsPage({ snapshot, onRefresh, onToast, onNavigate }: Props) {
  const syncedJson = JSON.stringify(snapshot.data.subagentRouting);
  const [draft, setDraft] = useState<SubagentRoutingConfig>(() => JSON.parse(syncedJson));
  const [saving, setSaving] = useState(false);

  // 仅当持久化配置内容真正变化时同步草稿，避免定时刷新清空未保存编辑
  useEffect(() => {
    setDraft(JSON.parse(syncedJson));
  }, [syncedJson]);

  const dirty = JSON.stringify(draft) !== syncedJson;
  const relays = snapshot.data.relays;

  const updateRole = (role: SubagentBuiltinRole, next: SubagentTargetConfig) => {
    setDraft((prev) => ({
      ...prev,
      roles: {
        ...prev.roles,
        [role]: next,
      },
    }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await window.antigravityApi.saveSubagentRouting(draft);
      await onRefresh();
      onToast('子智能体独立路由已保存并立即生效（无需重启 Antigravity）');
    } catch (err) {
      onToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">子智能体独立路由</h1>
          <p className="page-desc">
            让主对话继续用最强模型，把 Antigravity 派发的子智能体流量自动改道到你指定的中转站与模型
          </p>
        </div>
        <div className="row">
          <button
            className="btn btn-primary"
            disabled={saving || !dirty}
            onClick={handleSave}
          >
            <Save size={14} />
            {saving ? '正在保存...' : dirty ? '保存设置' : '已保存'}
          </button>
        </div>
      </div>

      <div className="alert alert-info" style={{ marginBottom: 16 }}>
        <strong>免重启即时生效：</strong>
        本地代理会自动识别父子派发请求，绝不误伤主对话；保存后立刻生效，无需重启 Antigravity。
        <br />
        <strong>客户端显示说明：</strong>
        Antigravity 界面中的子智能体卡片可能仍显示继承的原模型名，实际已切换至这里配置的中转站与模型（支持跨 Gemini / OpenAI / Claude 协议），可随时在「日志与用量」实时核验。
      </div>

      {relays.length === 0 && (
        <div className="alert alert-warn" style={{ marginBottom: 16 }}>
          你还没有添加任何中转站，请先前往「中转站」页添加后再配置子智能体路由。
        </div>
      )}

      {/* 总开关 */}
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="card-title" style={{ marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Bot size={16} />
              启用子智能体独立路由
              <span className={`badge ${draft.enabled ? 'badge-green' : 'badge-gray'}`}>
                {draft.enabled ? '已开启' : '已关闭'}
              </span>
            </div>
            <div className="form-hint" style={{ marginTop: 0 }}>
              关闭总开关时，所有子智能体都会原样跟随主对话的「模型与分流」规则，不做改道。
            </div>
          </div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => setDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
            />
            {draft.enabled ? '开启' : '关闭'}
          </label>
        </div>
      </div>

      {/* 卡片 1：统一默认子智能体 */}
      <div className="card" style={{ opacity: draft.enabled ? 1 : 0.65 }}>
        <div className="card-title">统一默认子智能体</div>
        <p className="form-hint" style={{ marginTop: 0, marginBottom: 12 }}>
          所有未单独指定的子智能体都会走这里配置的中转站与模型；不勾选时则跟随主对话原路由。
        </p>
        <TargetEditor
          idPrefix="subagent-default"
          target={draft.defaultTarget}
          relays={relays}
          disabled={!draft.enabled}
          fallbackLabel="当前：跟随主对话（不改道）"
          onChange={(next) => setDraft((prev) => ({ ...prev, defaultTarget: next }))}
        />
      </div>

      {/* 卡片 2：按内置角色可选细分 */}
      <div className="card" style={{ opacity: draft.enabled ? 1 : 0.65 }}>
        <div className="card-title">按内置角色可选细分（可选覆盖）</div>
        <p className="form-hint" style={{ marginTop: 0, marginBottom: 14 }}>
          适合精细化分流，例如让调研子智能体走便宜快模型、让执行子智能体走编程模型；未勾选时自动跟随上面的「统一默认子智能体」。
        </p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {ROLE_META.map((item) => (
            <div
              key={item.key}
              style={{
                border: '1px solid var(--border)',
                borderRadius: 8,
                padding: 14,
              }}
            >
              <div className="row" style={{ marginBottom: 6, alignItems: 'center' }}>
                <strong style={{ fontSize: 14 }}>{item.title}</strong>
                <span className="badge badge-blue mono">{item.badge}</span>
              </div>
              <div className="form-hint" style={{ marginTop: 0, marginBottom: 10 }}>
                {item.desc}
              </div>
              <TargetEditor
                idPrefix={`subagent-role-${item.key}`}
                target={draft.roles[item.key]}
                relays={relays}
                disabled={!draft.enabled}
                fallbackLabel="当前：跟随默认子智能体"
                onChange={(next) => updateRole(item.key, next)}
              />
            </div>
          ))}
        </div>
      </div>

      {/* 生图子智能体引导卡 */}
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="card-title" style={{ marginBottom: 4 }}>
              生图子智能体 <span className="badge badge-gray mono">image-generator</span>
            </div>
            <div className="form-hint" style={{ marginTop: 0 }}>
              生图子智能体的模型、接口模式和保存目录已在「生图设置」页面统一管理，无需在这里重复配置。
            </div>
          </div>
          <button className="btn btn-sm" onClick={() => onNavigate('imageGen')}>
            前往「生图设置」
            <ArrowRight size={14} />
          </button>
        </div>
      </div>

      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 8 }}>
        <button
          className="btn btn-primary"
          disabled={saving || !dirty}
          onClick={handleSave}
        >
          <Save size={14} />
          {saving ? '正在保存...' : dirty ? '保存设置' : '已保存'}
        </button>
      </div>
    </div>
  );
}
