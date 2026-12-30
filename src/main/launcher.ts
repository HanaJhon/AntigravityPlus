import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function checkAntigravityExists(exePath: string): boolean {
  return Boolean(exePath && fs.existsSync(exePath));
}

export function launchAntigravityExe(exePath: string): void {
  if (!exePath || !fs.existsSync(exePath)) {
    throw new Error(`找不到 Antigravity.exe（当前路径：${exePath || '未设置'}），请在「设置」中手动指定`);
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(exePath, [], {
    detached: true,
    stdio: 'ignore',
    cwd: path.dirname(exePath),
    env,
    windowsHide: false,
  });
  child.unref();
}

export async function restartAntigravityExe(exePath: string): Promise<void> {
  if (!exePath || !fs.existsSync(exePath)) {
    throw new Error(`找不到 Antigravity.exe（当前路径：${exePath || '未设置'}），请在「设置」中手动指定`);
  }
  const exeName = path.basename(exePath);
  // 仅温和结束 Antigravity.exe 进程，不触碰其他任何程序（绝不碰 pythonw.exe）
  await new Promise<void>((resolve) => {
    execFile('taskkill', ['/IM', exeName, '/F'], { windowsHide: true }, () => {
      resolve();
    });
  });
  await new Promise((r) => setTimeout(r, 800));
  launchAntigravityExe(exePath);
}
