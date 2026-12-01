/**
 * Short-lived ledger of requests NEXUS itself replayed against the monitored app (http.replay / deploy.verify).
 * A replay that fails makes the app report "the same" incident again; ingest consumes the matching fingerprint
 * so that echo does not count as a new occurrence.
 */

export interface ReplayFingerprintInput {
  method?: string | null;
  path?: string | null;
  body?: unknown;
}

/** JSON with sorted object keys (stable across key order). */
function stableJson(v: unknown): string {
  if (v === undefined) return '';
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? '';
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : stableJson(x))).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
    .join(',')}}`;
}

/** method + path (without query string / absolute origin) + stable JSON body. Null when there is no path. */
export function replayFingerprint(req: ReplayFingerprintInput | null | undefined): string | null {
  if (!req || typeof req.path !== 'string' || !req.path.trim()) return null;
  let path = req.path.trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      /* keep as is */
    }
  }
  path = path.split('?')[0]!.replace(/\/+$/, '') || '/';
  if (!path.startsWith('/')) path = `/${path}`;
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      /* plain text body */
    }
  }
  return `${String(req.method || 'GET').toUpperCase()} ${path} ${stableJson(body)}`;
}

export class ReplayLedger {
  private entries = new Map<string, number[]>();

  constructor(
    private ttlMs = 60_000,
    private now: () => number = Date.now,
  ) {}

  /** Records one replay of `req` (each record can be consumed once). */
  record(req: ReplayFingerprintInput | null | undefined): string | null {
    const fp = replayFingerprint(req);
    if (!fp) return null;
    this.prune();
    const list = this.entries.get(fp) ?? [];
    list.push(this.now() + this.ttlMs);
    this.entries.set(fp, list);
    return fp;
  }

  /** True (and removes one record) when `req` matches a replay recorded within the TTL. */
  consume(req: ReplayFingerprintInput | null | undefined): boolean {
    const fp = replayFingerprint(req);
    if (!fp) return false;
    this.prune();
    const list = this.entries.get(fp);
    if (!list?.length) return false;
    list.shift();
    if (!list.length) this.entries.delete(fp);
    return true;
  }

  size(): number {
    this.prune();
    let n = 0;
    for (const l of this.entries.values()) n += l.length;
    return n;
  }

  private prune() {
    const t = this.now();
    for (const [fp, list] of this.entries) {
      const alive = list.filter((exp) => exp > t);
      if (alive.length) this.entries.set(fp, alive);
      else this.entries.delete(fp);
    }
  }
}
