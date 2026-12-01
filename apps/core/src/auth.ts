/** Agent authentication: agentToken(id) = hex(HMAC-SHA256(NEXUS_MASTER_SECRET, id)), constant-time compare. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Permission, Principal } from '@nexus/contracts';

export function agentToken(masterSecret: string, agentId: string): string {
  return createHmac('sha256', masterSecret).update(agentId).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) {
    // still burn a comparison to keep timing uniform
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export function bearerFrom(header: string | string[] | undefined): string | null {
  const h = Array.isArray(header) ? header[0] : header;
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1]!.trim() : null;
}

export interface AgentPrincipal extends Principal {
  kind: 'agent';
  permissions: Permission[];
}

export class Authenticator {
  constructor(private masterSecret: string) {}

  tokenFor(agentId: string): string {
    return agentToken(this.masterSecret, agentId);
  }

  /** Checks a bearer token against one specific agent id. */
  matches(token: string, agentId: string): boolean {
    return safeEqual(token, this.tokenFor(agentId));
  }

  /** Finds the registered agent whose token matches (computed for every registered id). */
  identify(token: string, agentIds: string[]): string | null {
    let found: string | null = null;
    for (const id of agentIds) if (this.matches(token, id)) found = id;
    return found;
  }
}
