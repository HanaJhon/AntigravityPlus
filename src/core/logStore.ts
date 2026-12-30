import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LogQueryFilter, RequestLogEntry, UsageBucket, UsageSummary } from '../shared/types';
import { redactSecrets } from '../shared/redact';

const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024; // 10MB 轮转

function getStartOfTodayMs(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export class LogStore {
  readonly logFilePath: string;
  private entries: RequestLogEntry[] = [];

  constructor(dataDir: string) {
    this.logFilePath = path.join(dataDir, 'requests.jsonl');
    fs.mkdirSync(dataDir, { recursive: true });
    this.entries = this.loadAll();
  }

  private loadAll(): RequestLogEntry[] {
    if (!fs.existsSync(this.logFilePath)) return [];
    const text = fs.readFileSync(this.logFilePath, 'utf-8');
    const out: RequestLogEntry[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          out.push(entry as RequestLogEntry);
        }
      } catch {
        // 忽略损坏单行
      }
    }
    return out;
  }

  append(
    entry: Omit<RequestLogEntry, 'id' | 'timestamp'> & { id?: string; timestamp?: number },
    knownSecrets: string[] = []
  ): RequestLogEntry {
    const safeEntry = Object.fromEntries(
      Object.entries(entry).map(([key, value]) => [key, typeof value === 'string' ? redactSecrets(value, knownSecrets) : value])
    ) as Omit<RequestLogEntry, 'id' | 'timestamp'>;
    const safeLogEntry: RequestLogEntry = {
      ...safeEntry,
      id: entry.id || crypto.randomUUID().slice(0, 12),
      timestamp: entry.timestamp ?? Date.now(),
    };

    this.rotateIfNeeded();
    fs.appendFileSync(this.logFilePath, `${JSON.stringify(safeLogEntry)}\n`, 'utf-8');
    this.entries.push(safeLogEntry);
    if (this.entries.length > 5000) {
      this.entries = this.entries.slice(-5000);
    }
    return safeLogEntry;
  }

  private rotateIfNeeded(): void {
    try {
      if (!fs.existsSync(this.logFilePath)) return;
      const stat = fs.statSync(this.logFilePath);
      if (stat.size >= MAX_LOG_FILE_BYTES) {
        const archive = `${this.logFilePath}.prev`;
        if (fs.existsSync(archive)) fs.unlinkSync(archive);
        fs.renameSync(this.logFilePath, archive);
      }
    } catch {
      // ignore rotation errors
    }
  }

  query(filter: LogQueryFilter = {}): RequestLogEntry[] {
    let list = this.entries;
    if (filter.relayId) {
      list = list.filter((e) => e.relayId === filter.relayId);
    }
    if (filter.modelId) {
      list = list.filter((e) => e.modelId === filter.modelId);
    }
    if (filter.status === 'ok') {
      list = list.filter((e) => e.ok);
    } else if (filter.status === 'error') {
      list = list.filter((e) => !e.ok);
    }
    if (filter.requestSource && filter.requestSource !== 'all') {
      if (filter.requestSource === 'main') {
        list = list.filter((e) => (e.requestSource || 'main') === 'main');
      } else if (filter.requestSource === 'subagent') {
        list = list.filter((e) => Boolean(e.requestSource && e.requestSource.startsWith('subagent:')));
      } else if (filter.requestSource === 'image') {
        list = list.filter((e) => e.requestSource === 'image');
      }
    }
    if (filter.sinceMs) {
      list = list.filter((e) => e.timestamp >= filter.sinceMs!);
    }
    const limit = filter.limit && filter.limit > 0 ? filter.limit : 200;
    return list.slice(-limit).reverse();
  }

  getSummary(now = Date.now()): UsageSummary {
    const startOfToday = getStartOfTodayMs(now);
    const today = { requests: 0, successRequests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    const total = { requests: 0, successRequests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    const relayTodayMap = new Map<string, UsageBucket>();
    const relayTotalMap = new Map<string, UsageBucket>();
    const modelTodayMap = new Map<string, UsageBucket>();
    const modelTotalMap = new Map<string, UsageBucket>();

    const addBucket = (map: Map<string, UsageBucket>, key: string, label: string, e: RequestLogEntry) => {
      let b = map.get(key);
      if (!b) {
        b = { key, label, requests: 0, successRequests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        map.set(key, b);
      }
      b.requests += 1;
      if (e.ok) b.successRequests += 1;
      b.inputTokens += e.inputTokens || 0;
      b.outputTokens += e.outputTokens || 0;
      b.totalTokens += e.totalTokens || 0;
    };

    for (const e of this.entries) {
      total.requests += 1;
      if (e.ok) total.successRequests += 1;
      total.inputTokens += e.inputTokens || 0;
      total.outputTokens += e.outputTokens || 0;
      total.totalTokens += e.totalTokens || 0;
      addBucket(relayTotalMap, e.relayId || 'unknown', e.relayName || '未知中转站', e);
      addBucket(modelTotalMap, e.modelId || 'unknown', e.modelId || '未知模型', e);

      if (e.timestamp >= startOfToday) {
        today.requests += 1;
        if (e.ok) today.successRequests += 1;
        today.inputTokens += e.inputTokens || 0;
        today.outputTokens += e.outputTokens || 0;
        today.totalTokens += e.totalTokens || 0;
        addBucket(relayTodayMap, e.relayId || 'unknown', e.relayName || '未知中转站', e);
        addBucket(modelTodayMap, e.modelId || 'unknown', e.modelId || '未知模型', e);
      }
    }

    const sortDesc = (m: Map<string, UsageBucket>) =>
      Array.from(m.values()).sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

    return {
      today,
      total,
      byRelayToday: sortDesc(relayTodayMap),
      byRelayTotal: sortDesc(relayTotalMap),
      byModelToday: sortDesc(modelTodayMap),
      byModelTotal: sortDesc(modelTotalMap),
    };
  }

  clear(): void {
    this.entries = [];
    if (fs.existsSync(this.logFilePath)) {
      fs.writeFileSync(this.logFilePath, '', 'utf-8');
    }
  }
}
