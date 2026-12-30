import React, { useEffect, useState } from 'react';
import type { ImportPreview, RelayProtocol } from '../../shared/types';

interface Props {
  open: boolean;
  onClose: () => void;
  onSuccess: () => Promise<void>;
  onToast: (msg: string) => void;
}

export default function ImportModal({ open, onClose, onSuccess, onToast }: Props) {
  const [preview, setPreview] = useState<Omit<ImportPreview, 'rawApiKey'> | null>(null);
  const [relayName, setRelayName] = useState('主力中转站');
  const [protocol, setProtocol] = useState<RelayProtocol>('gemini');
  const [upstreamBaseUrl, setUpstreamBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [profileName, setProfileName] = useState('导入的方案');
  const [applyNow, setApplyNow] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    window.antigravityApi
      .previewImport()
      .then((res) => {
        setPreview(res);
        setUpstreamBaseUrl(res.isLoopback ? '' : res.gatewayUrl);
        setApiKey('');
      })
      .catch((err) => onToast(err instanceof Error ? err.message : String(err)));
  }, [open]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await window.antigravityApi.executeImport({
        relayName,
        protocol,
        upstreamBaseUrl,
        apiKey: apiKey.trim() || undefined,
        profileName,
        applyNow,
      });
      onToast(applyNow ? '导入成功并已应用到 Antigravity' : '导入成功，已创建中转站与情景方案');
      await onSuccess();
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2 className="modal-title">一键导入现有 Antigravity 配置</h2>

        {!preview ? (
          <p>正在读取现有配置...</p>
        ) : !preview.configExists ? (
          <div className="alert alert-warn">
            未在本机找到 <span className="mono">{preview.configPath}</span>，请直接去「中转站」手动添加。
          </div>
        ) : (
          <form onSubmit={handleSubmit}>
            <div className="alert alert-info">
              已检测到现有配置：包含 <strong>{preview.models.length}</strong> 个模型
              {preview.defaultModelId ? `（默认：${preview.defaultModelId}）` : ''}，
              密钥：{preview.hasApiKey ? <span className="mono">{preview.maskedApiKey}</span> : '未配置'}。
            </div>

            {preview.isLoopback && preview.loopbackWarning && (
              <div className="alert alert-warn">{preview.loopbackWarning}</div>
            )}

            <div className="form-group">
              <label className="form-label">导入后的中转站名称</label>
              <input
                className="input"
                required
                value={relayName}
                onChange={(e) => setRelayName(e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="form-label">上游中转站协议</label>
              <select
                className="select"
                value={protocol}
                onChange={(e) => setProtocol(e.target.value as RelayProtocol)}
              >
                <option value="gemini">Gemini 原生 (genai)</option>
                <option value="openai">OpenAI 兼容格式</option>
                <option value="claude">Claude / Anthropic 格式</option>
              </select>
            </div>

            <div className="form-group">
              <label className="form-label">上游中转站真实网址（严禁填 127.0.0.1）</label>
              <input
                className="input mono"
                required
                placeholder="例如：https://newapi.example.com"
                value={upstreamBaseUrl}
                onChange={(e) => setUpstreamBaseUrl(e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="form-label">
                API Key（{preview.hasApiKey ? '留空则沿用原配置中的密钥' : '请填写密钥'}）
              </label>
              <input
                className="input mono"
                type="password"
                placeholder={preview.hasApiKey ? `已读取 ${preview.maskedApiKey}，留空沿用` : 'sk-...'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="form-label">生成的情景方案名称</label>
              <input
                className="input"
                required
                value={profileName}
                onChange={(e) => setProfileName(e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="row" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={applyNow}
                  onChange={(e) => setApplyNow(e.target.checked)}
                />
                <span>导入后立即应用到 Antigravity（会先自动备份原 config.json）</span>
              </label>
            </div>

            <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
              <button type="button" className="btn" onClick={onClose}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? '导入中...' : '确认导入'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
