import fs from 'node:fs';
import path from 'node:path';
import { maskApiKey } from '../shared/redact';
import type { AppData } from '../shared/types';

export function sanitizeSnapshotData(data: AppData): AppData {
  return { ...data, localToken: '', relays: data.relays.map((relay) => ({ ...relay, apiKey: '', maskedApiKey: maskApiKey(relay.apiKey), hasApiKey: Boolean(relay.apiKey) })) };
}

export function isAllowedOpenPath(targetPath: string, allowedDirs: string[], allowMissing = false): boolean {
  try {
    const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
    const resolveBoundary = (candidate: string): string => {
      let current = path.resolve(candidate);
      const suffix: string[] = [];
      while (!fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) throw new Error('路径无有效祖先');
        suffix.unshift(path.basename(current));
        current = parent;
      }
      return normalize(path.join(fs.realpathSync(current), ...suffix));
    };
    const real = fs.existsSync(targetPath) ? normalize(fs.realpathSync(targetPath)) : (allowMissing ? resolveBoundary(targetPath) : (() => { throw new Error('路径不存在'); })());
    return allowedDirs.some((dir) => {
      if (!fs.existsSync(dir)) return allowMissing && real === resolveBoundary(dir);
      const root = normalize(fs.realpathSync(dir));
      return real === root || real.startsWith(`${root}${path.sep}`);
    });
  } catch { return false; }
}
