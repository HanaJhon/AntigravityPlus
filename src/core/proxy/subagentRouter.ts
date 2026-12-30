import type {
  Relay,
  RequestSource,
  SubagentBuiltinRole,
  SubagentRole,
  SubagentRoutingConfig,
  SubagentTargetConfig,
} from '../../shared/types';
import type { ThinkingLevel } from '../../shared/thinkingCatalog';

export interface SubagentDetectionResult {
  isSubagent: boolean;
  role?: SubagentBuiltinRole;
  reason?: string;
}

export interface ResolvedSubagentRoute {
  relay: Relay;
  upstreamModelId: string;
  role: SubagentRole;
  requestSource: RequestSource;
  matchedBy: 'role' | 'default';
  thinkingLevel?: ThinkingLevel;
}

const SENDER_RE = /\bsender=([^\s\]"'<>]+)/i;
const SUBAGENTS_BLOCK_RE = /<subagents>[\s\S]*?<\/subagents>/gi;

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const READ_ONLY_TOOLS = new Set([
  'read_file',
  'grep_search',
  'find_by_name',
  'search_web',
  'list_dir',
  'view_file',
  'find_files',
]);

const BROWSER_EXACT_TOOLS = new Set([
  'navigate',
  'click_element',
  'capture_browser',
  'open_browser_url',
  'playwright',
  'execute_browser_javascript',
  'read_browser_page',
]);

function extractPartsText(obj: unknown): string {
  if (!obj) return '';
  if (typeof obj === 'string') return obj;
  if (typeof obj !== 'object') return '';
  const rec = obj as Record<string, unknown>;
  if (!Array.isArray(rec.parts)) return '';
  const texts: string[] = [];
  for (const part of rec.parts) {
    if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
      texts.push((part as Record<string, unknown>).text as string);
    }
  }
  return texts.join('\n');
}

function extractToolNames(body: Record<string, unknown>): string[] {
  const tools = body.tools;
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const group of tools) {
    if (!group || typeof group !== 'object') continue;
    const { functionDeclarations, function_declarations } = group as Record<string, unknown>;
    for (const declarations of [functionDeclarations, function_declarations]) {
      if (!Array.isArray(declarations)) continue;
      for (const decl of declarations) {
        if (decl && typeof decl === 'object' && typeof decl.name === 'string') {
          names.push(decl.name.trim().toLowerCase());
        }
      }
    }
  }
  return names;
}

function isBrowserTool(name: string): boolean {
  if (name.startsWith('browser_')) return true;
  if (BROWSER_EXACT_TOOLS.has(name)) return true;
  return (
    name.includes('playwright') ||
    name.includes('open_browser_url') ||
    name.includes('capture_browser') ||
    name.includes('click_element')
  );
}

function classifySubagentRole(body: Record<string, unknown>): SubagentBuiltinRole {
  const toolNames = extractToolNames(body);
  const rawSystemText = extractPartsText(body.systemInstruction ?? body.system_instruction);
  // 去掉 <subagents>...</subagents> 兄弟列表，避免 self 子智能体继承父系统提示词时误判为 browser/research
  const cleanSystemText = rawSystemText.replace(SUBAGENTS_BLOCK_RE, ' ').toLowerCase();

  const hasBrowserTool = toolNames.some(isBrowserTool);
  if (hasBrowserTool) return 'browser';

  const hasWriteTool = toolNames.some((n) => WRITE_TOOLS.has(n));
  if (hasWriteTool) return 'self';

  if (
    cleanSystemText.includes('browser subagent') ||
    cleanSystemText.includes('built-in webview browser')
  ) {
    return 'browser';
  }

  if (/\bresearch subagent\b|\bread-only (sandbox|tools)\b/.test(cleanSystemText)) {
    return 'research';
  }

  return !toolNames.includes('run_command') && toolNames.some((n) => READ_ONLY_TOOLS.has(n))
    ? 'research'
    : 'self';
}

export function detectSubagentRequest(
  body: Record<string, unknown> | null | undefined
): SubagentDetectionResult {
  if (!body || typeof body !== 'object') {
    return { isSubagent: false, reason: 'empty_body' };
  }

  const contents = body.contents;
  if (!Array.isArray(contents) || contents.length === 0) {
    return { isSubagent: false, reason: 'empty_contents' };
  }

  // 红线 1：任何 user 消息包含 <USER_REQUEST> 绝对判定为主对话，严禁误伤
  for (const item of contents) {
    if (!item || typeof item !== 'object') continue;
    const role = (item as Record<string, unknown>).role;
    if (role !== undefined && role !== 'user') continue;
    const text = extractPartsText(item);
    if (text.includes('<USER_REQUEST>')) {
      return { isSubagent: false, reason: 'has_user_request' };
    }
  }

  // 红线 2：首条 user 消息必须包含 Antigravity 父子派发标准结构
  const first = contents[0];
  if (!first || typeof first !== 'object') {
    return { isSubagent: false, reason: 'invalid_first_content' };
  }
  const firstRole = (first as Record<string, unknown>).role;
  if (firstRole !== undefined && firstRole !== 'user') {
    return { isSubagent: false, reason: 'first_not_user' };
  }

  const firstText = extractPartsText(first);
  if (!firstText.includes('<SYSTEM_MESSAGE>') || !firstText.includes('[Message]')) {
    return { isSubagent: false, reason: 'missing_dispatch_tags' };
  }

  const senderMatch = SENDER_RE.exec(firstText);
  const sender = senderMatch?.[1]?.trim() || '';
  if (!sender || sender.toLowerCase() === 'system') {
    return { isSubagent: false, reason: 'invalid_sender' };
  }

  const role = classifySubagentRole(body);
  return { isSubagent: true, role, reason: `matched_${role}` };
}

export function getRequestSourceFromDetection(detection: SubagentDetectionResult): RequestSource {
  if (!detection.isSubagent) return 'main';
  return detection.role ? (`subagent:${detection.role}` as RequestSource) : 'subagent:default';
}

function matchEnabledTarget(
  target: SubagentTargetConfig | undefined,
  relays: Relay[]
): { relay: Relay; upstreamModelId: string; thinkingLevel?: ThinkingLevel } | null {
  if (!target?.enabled) return null;
  const relayId = target.relayId.trim();
  const model = target.model.trim();
  if (!relayId || !model) return null;
  const relay = relays.find((r) => r.id === relayId && r.enabled);
  if (!relay) return null;
  return { relay, upstreamModelId: model, thinkingLevel: target.thinkingLevel };
}

export function resolveSubagentRoute(
  detection: SubagentDetectionResult,
  config: SubagentRoutingConfig | undefined,
  relays: Relay[]
): ResolvedSubagentRoute | null {
  if (!detection.isSubagent || !config?.enabled) {
    return null;
  }

  const requestSource = getRequestSourceFromDetection(detection);

  if (detection.role) {
    const roleHit = matchEnabledTarget(config.roles?.[detection.role], relays);
    if (roleHit) {
      return {
        ...roleHit,
        role: detection.role,
        requestSource,
        matchedBy: 'role',
        thinkingLevel: roleHit.thinkingLevel,
      };
    }
  }

  const defaultHit = matchEnabledTarget(config.defaultTarget, relays);
  if (defaultHit) {
    return {
      ...defaultHit,
      role: detection.role || 'default',
      requestSource,
      matchedBy: 'default',
      thinkingLevel: defaultHit.thinkingLevel,
    };
  }

  return null;
}
