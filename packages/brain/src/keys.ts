/** Key conventions (INTEGRATION §7): `<prefix>:<id>` per node type. */
import type { KGNodeType, NodeRef } from '@nexus/contracts';

export const KEY_PREFIX: Record<KGNodeType, string> = {
  Company: 'company',
  Project: 'project',
  Application: 'app',
  Repository: 'repo',
  Service: 'service',
  Component: 'component',
  File: 'file',
  Agent: 'agent',
  User: 'user',
  Process: 'process',
  BusinessRule: 'rule',
  Decision: 'decision',
  Incident: 'incident',
  KnownIssue: 'knownissue',
  Solution: 'solution',
  Pattern: 'pattern',
  TestCase: 'testcase',
  Deployment: 'deployment',
  Library: 'library',
};

const PREFIX_TYPE = new Map<string, KGNodeType>(Object.entries(KEY_PREFIX).map(([t, p]) => [p, t as KGNodeType]));

/** Infers the node type from a conventional key ("component:pricing" → "Component"); null when unknown. */
export function typeForKey(key: string): KGNodeType | null {
  const i = key.indexOf(':');
  return i > 0 ? (PREFIX_TYPE.get(key.slice(0, i)) ?? null) : null;
}

/** NodeRef from a conventional key; throws for unknown prefixes. */
export function refFromKey(key: string): NodeRef {
  const type = typeForKey(key);
  if (!type) throw new Error(`Cannot infer node type from key "${key}"`);
  return { type, key };
}
