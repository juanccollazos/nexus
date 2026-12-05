/**
 * Connector & gate plug-in interfaces. A connector is a pure function of its input (+ brain/http access);
 * it must never contain agent-specific logic. New connectors plug in via `ConnectorRegistry.register(uses, fn)`.
 */
import type { BrainService } from '@nexus/contracts';
import type { ReplayLedger } from './replay-ledger.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface ConnectorContext {
  brain: BrainService;
  /** Aborted when the node times out, is cancelled or is reset by a loop. */
  signal: AbortSignal;
  /** Root run id (outward-facing run id). */
  runId: string;
  /** Display node id (e.g. "release/verify_deploy"). */
  nodeId: string;
  iteration: number;
  /** Reports human-readable progress (→ `node.progress` event). */
  progress(text: string): void;
  log(level: LogLevel, message: string): void;
  config: ConnectorConfig;
  fetch: typeof fetch;
}

export interface ConnectorConfig {
  /** Default repo ("owner/name") when an incident does not say it. */
  demoRepo?: string;
  /** Poll interval for deploy.verify (default 5000 ms). */
  deployPollMs?: number;
  /** Timeout for http.replay requests (default 15000 ms). */
  replayTimeoutMs?: number;
  /** deploy.verify: pause between replay attempts on network errors / 502-504 (default 3000 ms). */
  replayRetryMs?: number;
  /** Requests replayed by NEXUS (shared with incident ingest to ignore the app's echo reports). */
  replayLedger?: ReplayLedger;
}

export type Connector = (input: Record<string, unknown>, ctx: ConnectorContext) => Promise<Record<string, unknown>>;

/** Throw from a connector to control retry semantics. */
export class ConnectorError extends Error {
  constructor(
    message: string,
    public readonly code: string = 'CONNECTOR_FAILED',
    public readonly retryable: boolean = true,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ConnectorError';
  }
}

/** What the workflow builder catalog tells the Arquitecto about a connector (Spanish). */
export interface ConnectorMeta {
  description: string;
  /** Expected input fields, e.g. "{ baseUrl, request{method,path,body?}, expect: 'failure'|'success' }". */
  input?: string;
  /** Produced output fields. */
  output?: string;
  /** Platform-internal (e.g. the builder's own connectors): not offered to the Arquitecto. */
  internal?: boolean;
}

export class ConnectorRegistry {
  private readonly map = new Map<string, Connector>();
  private readonly metas = new Map<string, ConnectorMeta>();
  register(uses: string, fn: Connector, meta?: ConnectorMeta): this {
    this.map.set(uses, fn);
    if (meta) this.metas.set(uses, meta);
    return this;
  }
  /** Description for the builder catalog (null when the connector was registered without one). */
  describe(uses: string): ConnectorMeta | null {
    return this.metas.get(uses) ?? null;
  }
  get(uses: string): Connector | undefined {
    return this.map.get(uses);
  }
  has(uses: string): boolean {
    return this.map.has(uses);
  }
  list(): string[] {
    return [...this.map.keys()].sort();
  }
}
