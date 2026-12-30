import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  detectSubagentRequest,
  getRequestSourceFromDetection,
  resolveSubagentRoute,
} from '../src/core/proxy/subagentRouter';
import { AppStore, createDefaultSubagentRouting } from '../src/core/store';
import { LogStore } from '../src/core/logStore';
import type { Relay, SubagentRoutingConfig } from '../src/shared/types';

function makeDispatchText(sender = '2e7c8acb-0726-4179-a437-be5bbc87aa0f'): string {
  return `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T11:53:18Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=请执行子任务\n</SYSTEM_MESSAGE>`;
}

const RELAYS: Relay[] = [
  {
    id: 'r-main',
    name: '主站',
    protocol: 'gemini',
    baseUrl: 'https://main.example.com',
    apiKey: 'k-main',
    enabled: true,
  },
  {
    id: 'r-openai',
    name: 'OpenAI 子站',
    protocol: 'openai',
    baseUrl: 'https://openai.example.com',
    apiKey: 'k-openai',
    enabled: true,
  },
  {
    id: 'r-claude',
    name: 'Claude 调研站',
    protocol: 'claude',
    baseUrl: 'https://claude.example.com',
    apiKey: 'k-claude',
    enabled: true,
  },
  {
    id: 'r-disabled',
    name: '已停用站',
    protocol: 'openai',
    baseUrl: 'https://off.example.com',
    apiKey: 'k-off',
    enabled: false,
  },
];

describe('subagentRouter - detectSubagentRequest', () => {
  it('绝对不误伤含 <USER_REQUEST> 的主对话请求（即使包含系统消息）', () => {
    const body = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: makeDispatchText() },
            { text: '<USER_REQUEST>\n帮我写个函数\n</USER_REQUEST>' },
          ],
        },
      ],
      tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'write_file' }] }],
    };
    const res = detectSubagentRequest(body);
    expect(res.isSubagent).toBe(false);
    expect(getRequestSourceFromDetection(res)).toBe('main');
  });

  it('后续轮次中出现 <USER_REQUEST> 也绝对判定为主对话', () => {
    const body = {
      contents: [
        { role: 'user', parts: [{ text: makeDispatchText() }] },
        { role: 'model', parts: [{ text: '收到' }] },
        { role: 'user', parts: [{ text: '<USER_REQUEST>继续</USER_REQUEST>' }] },
      ],
    };
    expect(detectSubagentRequest(body).isSubagent).toBe(false);
  });

  it('不误伤无 <USER_REQUEST> 的标题/摘要类短系统请求', () => {
    const titleReq = {
      contents: [
        {
          role: 'user',
          parts: [{ text: 'Summarize this conversation into a 5-word title.' }],
        },
      ],
    };
    expect(detectSubagentRequest(titleReq).isSubagent).toBe(false);

    const systemSenderReq = {
      contents: [
        {
          role: 'user',
          parts: [{ text: makeDispatchText('system') }],
        },
      ],
    };
    expect(detectSubagentRequest(systemSenderReq).isSubagent).toBe(false);
  });

  it('精准识别通用/执行子智能体 (self)，不受 <subagents> 兄弟描述干扰', () => {
    const body = {
      systemInstruction: {
        parts: [
          {
            text: '<subagents>\n- browser: Browser subagent that operates a built-in webview browser\n- research: Research subagent with read-only tools\n</subagents>',
          },
        ],
      },
      contents: [{ role: 'user', parts: [{ text: makeDispatchText() }] }],
      tools: [
        {
          functionDeclarations: [
            { name: 'read_file' },
            { name: 'write_file' },
            { name: 'run_command' },
          ],
        },
      ],
    };
    const res = detectSubagentRequest(body);
    expect(res.isSubagent).toBe(true);
    expect(res.role).toBe('self');
    expect(getRequestSourceFromDetection(res)).toBe('subagent:self');
  });

  it('精准识别调研子智能体 (research)', () => {
    const body = {
      contents: [{ parts: [{ text: makeDispatchText() }] }], // 省略 role 默认视为 user
      tools: [
        {
          functionDeclarations: [
            { name: 'read_file' },
            { name: 'grep_search' },
            { name: 'search_web' },
          ],
        },
      ],
    };
    const res = detectSubagentRequest(body);
    expect(res.isSubagent).toBe(true);
    expect(res.role).toBe('research');
    expect(getRequestSourceFromDetection(res)).toBe('subagent:research');

    const bySysPrompt = {
      systemInstruction: { parts: [{ text: 'You are a read-only research subagent.' }] },
      contents: [{ role: 'user', parts: [{ text: makeDispatchText() }] }],
    };
    expect(detectSubagentRequest(bySysPrompt).role).toBe('research');
  });

  it('精准识别浏览器子智能体 (browser)', () => {
    const byTools = {
      contents: [{ role: 'user', parts: [{ text: makeDispatchText() }] }],
      tools: [
        {
          functionDeclarations: [
            { name: 'browser_navigate' },
            { name: 'click_element' },
            { name: 'read_file' },
          ],
        },
      ],
    };
    const res = detectSubagentRequest(byTools);
    expect(res.isSubagent).toBe(true);
    expect(res.role).toBe('browser');
    expect(getRequestSourceFromDetection(res)).toBe('subagent:browser');

    const bySysPrompt = {
      systemInstruction: {
        parts: [{ text: 'You are a browser subagent operating the built-in webview browser.' }],
      },
      contents: [{ role: 'user', parts: [{ text: makeDispatchText() }] }],
    };
    expect(detectSubagentRequest(bySysPrompt).role).toBe('browser');
  });
});

describe('subagentRouter - resolveSubagentRoute', () => {
  it('总开关关闭或非子智能体返回 null', () => {
    const cfg: SubagentRoutingConfig = {
      enabled: false,
      defaultTarget: { enabled: true, relayId: 'r-openai', model: 'gpt-5.4' },
      roles: {
        self: { enabled: true, relayId: 'r-openai', model: 'gpt-5.4' },
        research: { enabled: false, relayId: '', model: '' },
        browser: { enabled: false, relayId: '', model: '' },
      },
    };
    expect(resolveSubagentRoute({ isSubagent: true, role: 'self' }, cfg, RELAYS)).toBeNull();
    expect(resolveSubagentRoute({ isSubagent: false }, { ...cfg, enabled: true }, RELAYS)).toBeNull();
  });

  it('角色覆盖优先于 defaultTarget；角色未启用或中转站停用时安全回退到 defaultTarget', () => {
    const cfg: SubagentRoutingConfig = {
      enabled: true,
      defaultTarget: { enabled: true, relayId: 'r-openai', model: 'gpt-5.4-mini' },
      roles: {
        self: { enabled: false, relayId: '', model: '' },
        research: { enabled: true, relayId: 'r-claude', model: 'claude-haiku-4.5' },
        browser: { enabled: true, relayId: 'r-disabled', model: 'gpt-4o' },
      },
    };

    const researchRoute = resolveSubagentRoute({ isSubagent: true, role: 'research' }, cfg, RELAYS);
    expect(researchRoute?.relay.id).toBe('r-claude');
    expect(researchRoute?.upstreamModelId).toBe('claude-haiku-4.5');
    expect(researchRoute?.matchedBy).toBe('role');
    expect(researchRoute?.requestSource).toBe('subagent:research');

    const selfRoute = resolveSubagentRoute({ isSubagent: true, role: 'self' }, cfg, RELAYS);
    expect(selfRoute?.relay.id).toBe('r-openai');
    expect(selfRoute?.upstreamModelId).toBe('gpt-5.4-mini');
    expect(selfRoute?.matchedBy).toBe('default');
    expect(selfRoute?.requestSource).toBe('subagent:self');

    // browser 指向已停用中转站 → 自动安全回退到 defaultTarget
    const browserRoute = resolveSubagentRoute({ isSubagent: true, role: 'browser' }, cfg, RELAYS);
    expect(browserRoute?.relay.id).toBe('r-openai');
    expect(browserRoute?.upstreamModelId).toBe('gpt-5.4-mini');
    expect(browserRoute?.matchedBy).toBe('default');
  });
});

describe('AppStore & LogStore - 老数据无损迁移与日志来源筛选', () => {
  it('老版 app-data.json 缺少 subagentRouting 时无损补齐默认值，保存与删站清理正常', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-subagent-store-'));
    try {
      const legacyData = {
        version: 1,
        localToken: 'agp_legacy_token_1234567890',
        activeProfileId: 'builtin-official',
        settings: {
          proxyPort: 17778,
          autoStartProxy: true,
          minimizeToTrayOnClose: true,
          antigravityExePath: 'C:\\Antigravity.exe',
          theme: 'light',
        },
        relays: [RELAYS[0], RELAYS[1]],
        profiles: [],
      };
      fs.writeFileSync(path.join(tmpDir, 'app-data.json'), JSON.stringify(legacyData), 'utf-8');

      const store = new AppStore(tmpDir);
      expect(store.getData().subagentRouting).toEqual(createDefaultSubagentRouting());
      expect(store.getData().relays).toHaveLength(2);

      const saved = store.setSubagentRouting({
        enabled: true,
        defaultTarget: { enabled: true, relayId: 'r-openai', model: 'gpt-5.4' },
        roles: {
          self: { enabled: false, relayId: '', model: '' },
          research: { enabled: false, relayId: '', model: '' },
          browser: { enabled: false, relayId: '', model: '' },
        },
      });
      expect(saved.enabled).toBe(true);
      expect(saved.defaultTarget.model).toBe('gpt-5.4');

      // 删除被引用中转站时自动清理悬空引用
      store.deleteRelay('r-openai');
      expect(store.getData().subagentRouting.defaultTarget.relayId).toBe('');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('LogStore 支持按 requestSource 筛选（兼容无该字段的旧日志）', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-subagent-log-'));
    try {
      const logStore = new LogStore(tmpDir);
      logStore.append({
        modelId: 'gemini-4-neon',
        upstreamModelId: 'gemini-4-neon',
        relayId: 'r-main',
        relayName: '主站',
        protocol: 'gemini',
        stream: true,
        statusCode: 200,
        ok: true,
        retried: false,
        durationMs: 100,
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
      }); // 旧日志无 requestSource → 视为 main
      logStore.append({
        modelId: 'gemini-4-neon',
        upstreamModelId: 'claude-sonnet-4.6',
        relayId: 'r-claude',
        relayName: 'Claude 站',
        protocol: 'claude',
        stream: true,
        statusCode: 200,
        ok: true,
        retried: false,
        durationMs: 120,
        inputTokens: 15,
        outputTokens: 25,
        totalTokens: 40,
        requestSource: 'subagent:research',
      });
      logStore.append({
        modelId: 'mcp:nano-banana',
        upstreamModelId: 'nano-banana',
        relayId: 'r-main',
        relayName: '主站',
        protocol: 'gemini',
        stream: false,
        statusCode: 200,
        ok: true,
        retried: false,
        durationMs: 300,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requestSource: 'image',
      });

      expect(logStore.query({ requestSource: 'all' })).toHaveLength(3);
      expect(logStore.query({ requestSource: 'main' })).toHaveLength(1);
      expect(logStore.query({ requestSource: 'subagent' })).toHaveLength(1);
      expect(logStore.query({ requestSource: 'subagent' })[0].requestSource).toBe('subagent:research');
      expect(logStore.query({ requestSource: 'image' })).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

it.each([
  { hint: 'Read-only sandbox', snake: ['run_command', 'read_file'], camel: [], role: 'research' },
  { hint: 'Research subagent with read-only tools', snake: ['run_command'], camel: [], role: 'research' },
  { hint: '', snake: ['read_file'], camel: [], role: 'research' },
  { hint: '<subagents>Research subagent with read-only tools</subagents>', snake: ['run_command', 'read_file'], camel: [], role: 'self' },
  { hint: 'Read-only sandbox', snake: ['write_file'], camel: ['run_command'], role: 'self' },
  { hint: 'Read-only sandbox', snake: ['browser_navigate'], camel: ['write_file'], role: 'browser' },
  { hint: 'Built-in webview browser', snake: ['run_command', 'read_file'], camel: [], role: 'browser' },
])('classifies mixed declaration formats: $hint / $snake → $role', ({ hint, snake, camel, role }) => {
  const body = {
    system_instruction: { parts: [{ text: hint }] },
    contents: [{ role: 'user', parts: [{ text: makeDispatchText() }] }],
    tools: [{
      functionDeclarations: camel.map((name) => ({ name })),
      function_declarations: snake.map((name) => ({ name })),
    }],
  };
  expect(detectSubagentRequest(body)).toEqual({ isSubagent: true, role, reason: `matched_${role}` });
});
