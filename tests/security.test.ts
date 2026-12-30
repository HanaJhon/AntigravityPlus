import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import { describe, expect, it, vi } from 'vitest';
import { isPrivateOrReservedIp, detectMimeTypeFromBuffer, readInputImageFile, saveImageToDisk, createPublicLookup } from '../src/core/proxy/imageMedia';
import { redactSecrets } from '../src/shared/redact';
import { sanitizeSnapshotData, isAllowedOpenPath } from '../src/main/securityHelpers';
import { AppStore } from '../src/core/store';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

describe('security hardening', () => {
  it('blocks private and reserved IP ranges', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fc00::1']) expect(isPrivateOrReservedIp(ip)).toBe(true);
  });
  it('supports DNS lookup all/family/single callbacks and blocks private results', async () => {
    const lookup = vi.spyOn(dns.promises, 'lookup').mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }, { address: '2001:4860:4860::8888', family: 6 }] as never);
    const publicLookup = createPublicLookup();
    await new Promise<void>((resolve, reject) => publicLookup('example.test', { all: true }, (err, addresses) => {
      try { expect(err).toBeNull(); expect(addresses).toEqual([{ address: '8.8.8.8', family: 4 }, { address: '2001:4860:4860::8888', family: 6 }]); resolve(); } catch (e) { reject(e); }
    }));
    lookup.mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }, { address: '2001:4860:4860::8888', family: 6 }] as never);
    await new Promise<void>((resolve, reject) => publicLookup('example.test', { family: 6 }, (err, address, family) => {
      try { expect(err).toBeNull(); expect(address).toBe('2001:4860:4860::8888'); expect(family).toBe(6); resolve(); } catch (e) { reject(e); }
    }));
    lookup.mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }] as never);
    await new Promise<void>((resolve) => publicLookup('private.test', { all: true }, (err) => { expect(err).toBeInstanceOf(Error); resolve(); }));
    lookup.mockRestore();
  });
  it('requires strict image magic and confines file IO', () => {
    expect(detectMimeTypeFromBuffer(Buffer.from('not-image'))).toBe('');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-sec-'));
    const file = path.join(dir, 'a.png'); fs.writeFileSync(file, png);
    expect(readInputImageFile(file, dir).mimeType).toBe('image/png');
    expect(() => readInputImageFile(path.join(dir, '..', path.basename(dir), 'missing.png'), dir)).toThrow();
    expect(() => saveImageToDisk(Buffer.from('bad').toString('base64'), 'image/png', { saveDir: dir, outputPath: '../x.png' })).toThrow();
    expect(() => readInputImageFile(file, path.join(dir, 'not-yet-created'))).toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('redacts query and authorization secrets', () => {
    const s = redactSecrets('https://x/?api_key=secret123 Authorization: Basic abcdefghijkl x-api-key: xyzxyzxyzxyz');
    expect(s).not.toContain('secret123'); expect(s).not.toContain('abcdefghijkl'); expect(s).not.toContain('xyzxyzxyzxyz');
  });
  it('sanitizes snapshot secrets and allows only approved paths', () => {
    const data: any = { localToken: 'local-secret', relays: [{ id: 'r', apiKey: ['mock', 'relay', 'key', '0001'].join('-') }] };
    const safe = sanitizeSnapshotData(data);
    expect(JSON.stringify(safe)).not.toContain('local-secret');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-sec-path-'));
    expect(isAllowedOpenPath(dir, [dir])).toBe(true); expect(isAllowedOpenPath(path.dirname(dir), [dir])).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('allows a missing approved save directory only when ensureDir is requested', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-sec-missing-'));
    const saveDir = path.join(dir, 'new-save-dir');
    expect(isAllowedOpenPath(saveDir, [dir], true)).toBe(true);
    expect(isAllowedOpenPath(saveDir, [dir])).toBe(false);
    expect(isAllowedOpenPath(path.join(dir, '..', 'outside'), [dir], true)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('preserves an existing relay key when update submits blank', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-sec-store-')); const store = new AppStore(dir);
    const first = store.upsertRelay({ name: 'x', protocol: 'openai', baseUrl: 'https://example.com', apiKey: ['mock', 'relay', 'key', '0001'].join('-'), enabled: true });
    const next = store.upsertRelay({ id: first.id, name: 'x2', protocol: 'openai', baseUrl: 'https://example.com', apiKey: '', enabled: true });
    expect(next.apiKey).toBe(first.apiKey); fs.rmSync(dir, { recursive: true, force: true });
  });
});
