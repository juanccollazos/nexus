/**
 * Workflow diff for the builder: a line diff of the YAML texts (what the person reviews) plus a structural
 * diff of the parsed definitions (which nodes/loops/top-level fields changed — drives the canvas flags).
 */
import type { DiffLine, StructuralDiff, WorkflowDefinition, WorkflowDiff } from '@nexus/contracts';
import { peekDefinition } from './validate.ts';

/** Above this many lines in the changed middle section, skip LCS and report a full replacement. */
const MAX_LCS_LINES = 2500;

export function workflowDiff(before: string | null, after: string | null): WorkflowDiff {
  const { lines, stats } = lineDiff(before ?? '', after ?? '');
  const a = before ? peekDefinition(before) : null;
  const b = after ? peekDefinition(after) : null;
  return { lines, stats, structural: b ? structuralDiff(a, b) : null };
}

export function lineDiff(before: string, after: string): { lines: DiffLine[]; stats: { added: number; removed: number } } {
  const A = splitLines(before);
  const B = splitLines(after);
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;

  const out: DiffLine[] = [];
  for (let i = 0; i < pre; i++) out.push({ op: 'eq', text: A[i]!, a: i + 1, b: i + 1 });

  const a = A.slice(pre, A.length - suf);
  const b = B.slice(pre, B.length - suf);
  if (a.length * b.length > MAX_LCS_LINES * MAX_LCS_LINES || a.length > MAX_LCS_LINES * 4 || b.length > MAX_LCS_LINES * 4) {
    a.forEach((t, i) => out.push({ op: 'del', text: t, a: pre + i + 1, b: null }));
    b.forEach((t, j) => out.push({ op: 'add', text: t, a: null, b: pre + j + 1 }));
  } else {
    // LCS table (lengths of the LCS of suffixes a[i..], b[j..])
    const n = a.length;
    const m = b.length;
    const w = m + 1;
    const L = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        L[i * w + j] = a[i] === b[j] ? L[(i + 1) * w + j + 1]! + 1 : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        out.push({ op: 'eq', text: a[i]!, a: pre + i + 1, b: pre + j + 1 });
        i++;
        j++;
      } else if (L[(i + 1) * w + j]! >= L[i * w + j + 1]!) {
        out.push({ op: 'del', text: a[i]!, a: pre + i + 1, b: null });
        i++;
      } else {
        out.push({ op: 'add', text: b[j]!, a: null, b: pre + j + 1 });
        j++;
      }
    }
    for (; i < n; i++) out.push({ op: 'del', text: a[i]!, a: pre + i + 1, b: null });
    for (; j < m; j++) out.push({ op: 'add', text: b[j]!, a: null, b: pre + j + 1 });
  }

  for (let k = 0; k < suf; k++) {
    const ia = A.length - suf + k;
    const ib = B.length - suf + k;
    out.push({ op: 'eq', text: A[ia]!, a: ia + 1, b: ib + 1 });
  }
  return {
    lines: out,
    stats: { added: out.filter((l) => l.op === 'add').length, removed: out.filter((l) => l.op === 'del').length },
  };
}

function splitLines(s: string): string[] {
  if (!s) return [];
  const lines = s.replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const TOP_LEVEL: Array<keyof WorkflowDefinition> = ['name', 'description', 'trigger', 'inputs', 'outputs'];

export function structuralDiff(before: WorkflowDefinition | null, after: WorkflowDefinition): StructuralDiff {
  const an = new Map((before?.nodes ?? []).map((n) => [n.id, n as unknown as Record<string, unknown>]));
  const bn = new Map(after.nodes.map((n) => [n.id, n as unknown as Record<string, unknown>]));
  const al = new Map((before?.loops ?? []).map((l) => [l.id, l as unknown as Record<string, unknown>]));
  const bl = new Map(after.loops.map((l) => [l.id, l as unknown as Record<string, unknown>]));
  return {
    nodesAdded: [...bn.keys()].filter((id) => !an.has(id)),
    nodesRemoved: [...an.keys()].filter((id) => !bn.has(id)),
    nodesChanged: changed(an, bn),
    loopsAdded: [...bl.keys()].filter((id) => !al.has(id)),
    loopsRemoved: [...al.keys()].filter((id) => !bl.has(id)),
    loopsChanged: changed(al, bl),
    topLevelChanged: before ? TOP_LEVEL.filter((k) => stable(before[k]) !== stable(after[k])) : [],
  };
}

function changed(a: Map<string, Record<string, unknown>>, b: Map<string, Record<string, unknown>>) {
  const out: Array<{ id: string; fields: string[] }> = [];
  for (const [id, nb] of b) {
    const na = a.get(id);
    if (!na) continue;
    const fields = [...new Set([...Object.keys(na), ...Object.keys(nb)])].filter((k) => stable(na[k]) !== stable(nb[k])).sort();
    if (fields.length) out.push({ id, fields });
  }
  return out;
}

/** JSON with sorted keys (key order in YAML must not count as a change). */
function stable(v: unknown): string {
  return JSON.stringify(v ?? null, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0))) : x,
  );
}
