#!/usr/bin/env node
/**
 * Fires a real checkout request against the deployed demo app (fallback for the live demo).
 *
 * Usage: node scripts/demo-trigger.mjs <b1|b2|b3|ok> [--url https://…] [--full]
 *   b1  unknown coupon "NOEXISTE"        → TypeError in src/pricing.ts#applyCoupon
 *   b2  quantity "2,5"                   → RangeError in src/pricing.ts#computeTotals
 *   b3  currency "EUR"                   → TypeError in src/currency.ts#formatMoney
 *   ok  valid cart with coupon in USD    → 200
 */
import { demoAppUrl } from './demo-lib.mjs';

export const SCENARIOS = {
  b1: { items: [{ sku: 'CAM-001', quantity: 1 }], couponCode: 'NOEXISTE', currency: 'COP' },
  b2: { items: [{ sku: 'TAZ-002', quantity: '2,5' }], currency: 'COP' },
  b3: { items: [{ sku: 'CAM-001', quantity: 1 }], currency: 'EUR' },
  ok: { items: [{ sku: 'CAM-001', quantity: 2 }], couponCode: 'FUNNEL20', currency: 'USD' },
};

const args = process.argv.slice(2);
const scenarioId = (args.find((a) => !a.startsWith('--')) ?? '').toLowerCase();
const urlIndex = args.indexOf('--url');
const baseUrl = (urlIndex >= 0 ? args[urlIndex + 1] : demoAppUrl()).replace(/\/+$/, '');
const full = args.includes('--full');

const body = SCENARIOS[scenarioId];
if (!body) {
  console.error('Uso: node scripts/demo-trigger.mjs <b1|b2|b3|ok> [--url <baseUrl>] [--full]');
  process.exit(2);
}

console.log(`→ POST ${baseUrl}/api/checkout ${JSON.stringify(body)}`);
const started = Date.now();
let response;
try {
  response = await fetch(`${baseUrl}/api/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
} catch (error) {
  console.error(`✗ La petición falló: ${error.message}`);
  process.exit(1);
}

const text = await response.text();
let data;
try {
  data = JSON.parse(text);
} catch {
  data = text;
}

const color = response.status >= 500 ? 31 : response.status >= 400 ? 33 : 32;
console.log(`\x1b[${color}m← HTTP ${response.status}\x1b[0m (${Date.now() - started} ms)`);

if (full || typeof data !== 'object' || data === null || response.status < 500) {
  console.log(typeof data === 'string' ? data : JSON.stringify(data, null, 2));
} else {
  console.log(`  error:       ${data.error}`);
  console.log(`  incidentId:  ${data.incidentId}`);
  console.log(`  reportado:   ${data.reported ? 'sí, NEXUS lo recibió' : `no (${data.reportError ?? 'sin detalle'})`}`);
  if (data.nexus) console.log(`  nexus:       ${JSON.stringify(data.nexus)}`);
  if (data.report?.error?.stack) {
    console.log('  stack:');
    for (const line of data.report.error.stack.split('\n').slice(0, 6)) console.log(`    ${line}`);
  }
  console.log('  (usa --full para ver el reporte completo)');
}
