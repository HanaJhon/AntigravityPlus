import type { RealAntigravityConfigStatus } from '../../shared/types';

export function formatRealModeLabel(realConfig: RealAntigravityConfigStatus): string {
  if (!realConfig.configExists) return '未找到配置文件';
  if (realConfig.mode === 'official') return '官方直连';
  if (realConfig.mode === 'managed-proxy') return '已由本软件接管';
  return `外部代理 ${realConfig.gatewayUrl || '（未知地址）'}`;
}
