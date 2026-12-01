import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDemoScenarios, triggerDemoScenario } from '../src/demo.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CATALOG_SKUS = [
  ...readFileSync(join(REPO_ROOT, 'demo-app/src/catalog.ts'), 'utf8').matchAll(/sku:\s*'([A-Z]+-\d+)'/g),
].map((m) => m[1]);

type Body = { items: Array<{ sku: string; quantity: unknown }>; couponCode?: string; currency?: string };

const servers: Server[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

async function startServer(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-demo-'));
  tmpDirs.push(dir);
  return dir;
}

describe('loadDemoScenarios', () => {
  it('loads B1–B3 from the real config with real SKUs', () => {
    const scenarios = loadDemoScenarios(REPO_ROOT);
    const byId = new Map(scenarios.map((s) => [s.id, s]));
    expect([...byId.keys()].slice(0, 3)).toEqual(['b1-coupon', 'b2-quantity', 'b3-currency']);
    expect(CATALOG_SKUS.length).toBeGreaterThan(0);

    for (const s of scenarios) {
      expect(s.title.length).toBeGreaterThan(0);
      expect(s.description.length).toBeGreaterThan(0);
      expect(s.request).toMatchObject({ method: 'POST', path: '/api/checkout' });
      const body = s.request.body as Body;
      expect(body.items.length).toBeGreaterThan(0);
      for (const item of body.items) expect(CATALOG_SKUS).toContain(item.sku);
    }
    expect((byId.get('b1-coupon')!.request.body as Body).couponCode).toBe('NOEXISTE');
    expect((byId.get('b2-quantity')!.request.body as Body).items[0]!.quantity).toBe('2,5');
    expect((byId.get('b3-currency')!.request.body as Body).currency).toBe('EUR');
  });

  it('returns [] when the file is missing and throws on invalid content', () => {
    const root = tempRoot();
    expect(loadDemoScenarios(root)).toEqual([]);

    mkdirSync(join(root, 'config'));
    writeFileSync(join(root, 'config/demo-scenarios.yaml'), 'scenarios:\n  - id: Bad Id\n    title: x\n');
    expect(() => loadDemoScenarios(root)).toThrow(/Invalid config\/demo-scenarios\.yaml/);

    writeFileSync(
      join(root, 'config/demo-scenarios.yaml'),
      '- id: only\n  title: Solo\n  request: { method: get, path: /api/health }\n',
    );
    expect(loadDemoScenarios(root)).toEqual([
      { id: 'only', title: 'Solo', description: '', request: { method: 'GET', path: '/api/health' } },
    ]);
  });
});

describe('triggerDemoScenario', () => {
  it('performs the real request and parses a JSON response', async () => {
    let received: { method?: string; url?: string; type?: string; body: string } = { body: '' };
    const appUrl = await startServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received = { method: req.method, url: req.url, type: req.headers['content-type'], body };
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'TypeError: boom', incidentId: 'evt_1', reported: true }));
      });
    });
    const [b1] = loadDemoScenarios(REPO_ROOT);
    const out = await triggerDemoScenario(b1!, `${appUrl}/`);
    expect(out.status).toBe(500);
    expect(out.body).toEqual({ error: 'TypeError: boom', incidentId: 'evt_1', reported: true });
    expect(out.url).toBe(`${appUrl}/api/checkout`);
    expect(out.durationMs).toBeTypeOf('number');
    expect(received.method).toBe('POST');
    expect(received.url).toBe('/api/checkout');
    expect(received.type).toBe('application/json');
    expect(JSON.parse(received.body)).toEqual(b1!.request.body);
  });

  it('returns text bodies as strings', async () => {
    const appUrl = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('plain ok');
    });
    const out = await triggerDemoScenario(
      { id: 'health', title: 'h', description: '', request: { method: 'GET', path: '/api/health' } },
      appUrl,
    );
    expect(out).toMatchObject({ status: 200, body: 'plain ok' });
  });

  it('throws a clear error on network failure', async () => {
    const appUrl = await startServer(() => {});
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    const [b1] = loadDemoScenarios(REPO_ROOT);
    await expect(triggerDemoScenario(b1!, appUrl)).rejects.toThrow(/Demo scenario "b1-coupon": request POST .* failed/);
    await expect(triggerDemoScenario(b1!, '')).rejects.toThrow(/DEMO_APP_URL/);
  });
});
