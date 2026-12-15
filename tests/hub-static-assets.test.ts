import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { get } from "node:http";
import { gunzipSync } from "node:zlib";
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { HubServer } from '../src/hub/server.js';

it('serves bundled PDF workers and WebP portraits with their MIME types and existing CSP', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hub-assets-'));
  const clientDir = path.join(root, 'client'); await mkdir(clientDir);
  const assets = [ ['reader.mjs', 'text/javascript', 'export const fixture = true;'], ['decoder.wasm', 'application/wasm', 'synthetic wasm bytes'], ['portrait.webp', 'image/webp', 'synthetic WebP bytes'] ] as const;
  for (const [name, , bytes] of assets) await writeFile(path.join(clientDir, name), bytes);
  const hub = await HubServer.start({ stateDir: path.join(root, 'state'), clientDir });
  try {
    const expired = await fetch(`${hub.url}/__tarocub_download/expired`);
    expect(expired.status).toBe(204); expect(expired.headers.get('cache-control')).toBe('no-store'); expect(await expired.text()).toBe('');
    for (const [name, mime, bytes] of assets) {
      const response = await fetch(`${hub.url}/${name}`);
      expect(response.status).toBe(200); expect(response.headers.get('content-type')).toBe(mime);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(response.headers.get('content-security-policy')).not.toContain("'unsafe-eval'");
      expect(await response.text()).toBe(bytes);
    }
  } finally { await hub.close(); await rm(root, { recursive: true, force: true }); }
});

it('negotiates and reuses gzip for public built scripts without changing decoded bytes or CSP', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hub-asset-encoding-'));
  const clientDir = path.join(root, 'client');
  await mkdir(path.join(clientDir, 'assets'), { recursive: true });
  const script = 'assets/example-content.js';
  const old = Buffer.from('console.log("a synthetic public bundle")\n'.repeat(5_000));
  const next = Buffer.from('console.log("b synthetic public bundle")\n'.repeat(5_000));
  await writeFile(path.join(clientDir, script), old);
  const restrictedAssets = [
    ['plugin-sandbox.html', 'sandbox allow-scripts allow-forms', "form-action 'none'", "script-src 'unsafe-inline' 'wasm-unsafe-eval'", "worker-src 'none'"],
    ['html-preview-sandbox.html', 'sandbox allow-scripts', "connect-src 'none'", "object-src 'none'", "form-action 'none'", "worker-src 'none'"],
    ['widget-sandbox.html', 'sandbox allow-scripts', 'media-src https:'],
    ['assets/canvas-node.worker-fixture.js', "connect-src 'none'", "worker-src 'none'"],
  ] as const;
  for (const [file] of restrictedAssets) await writeFile(path.join(clientDir, file), old);
  const hub = await HubServer.start({ stateDir: path.join(root, 'state'), clientDir });
  try {
    const read = (file: string, encoding: string) => new Promise<{ body: Buffer; headers: import("node:http").IncomingHttpHeaders }>((resolve, reject) => {
      const request = get(hub.url + '/' + file, { headers: { 'Accept-Encoding': encoding } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ body: Buffer.concat(chunks), headers: res.headers }));
      });
      request.on('error', reject);
    });
    const plain = await read(script, 'br, gzip ; q=0, *;q=1');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers.vary).toBe('Accept-Encoding');
    expect(plain.body).toEqual(old);
    expect((await read(script, 'gzip;q=0.2, identity;q=1')).body).toEqual(old);
    const gzipped = await read(script, 'br, gzip, deflate');
    expect(gzipped.headers['content-encoding']).toBe('gzip');
    expect(gzipped.headers.vary).toBe('Accept-Encoding');
    expect(gzipped.headers['content-type']).toBe(plain.headers['content-type']);
    expect(gzipped.headers['content-security-policy']).toBe(plain.headers['content-security-policy']);
    for (const [encoding, response] of [['identity', plain], ['gzip', gzipped]] as const) {
      const directives = response.headers['content-security-policy']?.split('; ');
      expect.soft(directives, `${encoding} connect-src`).toContain("connect-src 'self' https: wss: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*");
      expect.soft(directives, `${encoding} media-src`).toContain("media-src 'self' blob:");
    }
    expect(gzipped.body.length).toBeLessThan(old.length / 10);
    expect(gunzipSync(gzipped.body)).toEqual(old);
    expect((await read(script, '*')).body).toEqual(gzipped.body);
    for (const [file, ...requiredDirectives] of restrictedAssets) {
      const response = await read(file, 'gzip');
      expect(response.headers['content-encoding']).toBeUndefined();
      expect(response.headers.vary).toBeUndefined();
      expect(response.headers['content-security-policy']?.split('; ')).toEqual(expect.arrayContaining(requiredDirectives));
      expect(response.body).toEqual(old);
    }
    await writeFile(path.join(clientDir, script), next);
    expect(gunzipSync((await read(script, 'gzip')).body)).toEqual(next);
  } finally { await hub.close(); await rm(root, { recursive: true, force: true }); }
});
