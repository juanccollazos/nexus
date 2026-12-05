/**
 * Edits on the workflow YAML TEXT through the `yaml` Document API: comments, key order and formatting of
 * untouched parts survive (unlike parse → mutate → stringify). Used by manual form edits in the builder and
 * to stamp the published version number.
 */
import { isMap, isSeq, parse, parseDocument, type Document, type YAMLMap, type YAMLSeq } from 'yaml';
import type { NodeEditOp } from '@nexus/contracts';
import { HttpError } from '../util.ts';

/** No line folding: long descriptions and JSONata expressions must stay on one line. */
const TO_STRING = { lineWidth: 0, flowCollectionPadding: false } as const;

const KIND_FIELDS: Record<string, string> = { skill: 'agent', uses: 'system', gate: 'gate', condition: 'condition', waitSec: 'gate' };
const OPTIONAL_FIELDS = new Set(['description', 'when']);
const NUMERIC_FIELDS = new Set(['timeoutSec', 'retry.max', 'waitSec']);
const TRIGGERS = new Set(['all_success', 'all_done', 'none_failed_min_one_success']);

function load(yamlText: string): Document {
  let doc: Document;
  try {
    doc = parseDocument(yamlText);
  } catch (e) {
    throw new HttpError(422, 'YAML_INVALID', `El YAML no se puede editar: ${(e as Error).message.split('\n')[0]}`);
  }
  if (doc.errors.length) throw new HttpError(422, 'YAML_INVALID', `El YAML no se puede editar: ${doc.errors[0]!.message.split('\n')[0]}`);
  if (!isMap(doc.contents)) throw new HttpError(422, 'YAML_INVALID', 'El YAML no es un objeto');
  return doc;
}

const TOP_VERSION_RE = /^version:[ \t]*[^\n#]*?([ \t]*#.*)?$/m;

/**
 * Sets the top-level `version` (NEXUS assigns version numbers at publish time). A targeted replacement of the
 * top-level `version:` line keeps every other byte; the Document API is the fallback (line missing or unusual).
 */
export function setVersion(yamlText: string, version: number): string {
  const doc = load(yamlText);
  const m = TOP_VERSION_RE.exec(yamlText);
  if (m) {
    const out = `${yamlText.slice(0, m.index)}version: ${version}${m[1] ?? ''}${yamlText.slice(m.index + m[0].length)}`;
    if (sameData(out, { ...(doc.toJS() as Record<string, unknown>), version })) return out;
  }
  doc.set('version', version);
  return safeString(yamlText, doc);
}

/** Applies node/loop edit operations, in order. Unknown ids or fields that do not fit the node kind → 400. */
export function applyNodeEdits(yamlText: string, ops: NodeEditOp[]): string {
  const doc = load(yamlText);
  const nodes = doc.get('nodes', true);
  if (!isSeq(nodes)) throw new HttpError(422, 'YAML_INVALID', 'El YAML no tiene una lista "nodes"');

  for (const op of ops) {
    if (op.op === 'set_loop') {
      const loops = doc.get('loops', true);
      const idx = isSeq(loops) ? indexById(loops, op.loopId) : -1;
      if (idx < 0) throw new HttpError(400, 'UNKNOWN_LOOP', `No existe el bucle "${op.loopId}"`);
      const value = op.field === 'maxIterations' ? toInt(op.value, 'maxIterations') : String(op.value);
      doc.setIn(['loops', idx, op.field], value);
      continue;
    }
    const idx = indexById(nodes, op.nodeId);
    if (idx < 0) throw new HttpError(400, 'UNKNOWN_NODE', `No existe el nodo "${op.nodeId}"`);
    if (op.op === 'remove_node') {
      nodes.delete(idx);
      // drop explicit dependencies on the removed node (template references are reported by validation)
      for (const item of nodes.items) {
        if (!isMap(item)) continue;
        const deps = item.get('dependsOn', true);
        if (isSeq(deps)) {
          const k = deps.items.findIndex((d) => scalarValue(d) === op.nodeId);
          if (k >= 0) deps.delete(k);
        }
      }
      continue;
    }
    // set
    const node = nodes.items[idx];
    const kind = isMap(node) ? String((node as YAMLMap).get('kind') ?? '') : '';
    const required = KIND_FIELDS[op.field];
    if (required && kind !== required) throw new HttpError(400, 'FIELD_NOT_ALLOWED', `"${op.field}" no aplica a un nodo de tipo ${kind} ("${op.nodeId}")`);
    const empty = op.value === null || op.value === '';
    if (empty) {
      if (!OPTIONAL_FIELDS.has(op.field)) throw new HttpError(400, 'FIELD_REQUIRED', `"${op.field}" no se puede dejar vacío`);
      doc.deleteIn(['nodes', idx, op.field]);
      continue;
    }
    let value: string | number = NUMERIC_FIELDS.has(op.field) ? toInt(op.value, op.field) : String(op.value);
    if (op.field === 'trigger' && !TRIGGERS.has(String(value))) throw new HttpError(400, 'INVALID_TRIGGER', `Trigger inválido "${value}"`);
    if (op.field === 'name') value = String(value).trim();
    doc.setIn(['nodes', idx, ...op.field.split('.')], value);
  }
  return safeString(yamlText, doc);
}

/** Stringifies the edited document keeping the original text of untouched lines, but never at the cost of the data. */
function safeString(original: string, doc: Document): string {
  const edited = doc.toString(TO_STRING);
  const merged = preserveFormatting(original, edited);
  return merged !== edited && sameData(merged, doc.toJS()) ? merged : edited;
}

/** True when `text` parses to exactly `data` (JSON comparison). */
function sameData(text: string, data: unknown): boolean {
  try {
    return JSON.stringify(parse(text, { maxAliasCount: 50 })) === JSON.stringify(data);
  } catch {
    return false;
  }
}

/**
 * The yaml stringifier normalizes untouched lines too (`[a, b]` → `[ a, b ]`, sequence indentation). Lines whose
 * content is the same modulo inner whitespace — and whose INDENTATION is identical — keep their ORIGINAL text, so
 * the diff only shows what the edit changed. Callers must check the result still parses to the same data
 * (`safeString`): mixing two indentation styles can produce invalid YAML.
 */
export function preserveFormatting(original: string, edited: string): string {
  const A = original.replace(/\r\n/g, '\n').split('\n');
  const B = edited.split('\n');
  const key = (l: string) => {
    const lead = /^[ \t]*/.exec(l)![0];
    return lead + l.slice(lead.length).replace(/([[{])\s+/g, '$1').replace(/\s+([\]}])/g, '$1').replace(/\s+/g, ' ').trimEnd();
  };
  const ka = A.map(key);
  const kb = B.map(key);
  const n = A.length;
  const m = B.length;
  if (n * m > 4_000_000) return edited;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) L[i * w + j] = ka[i] === kb[j] ? L[(i + 1) * w + j + 1]! + 1 : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (j < m) {
    if (i < n && ka[i] === kb[j]) {
      out.push(A[i]!);
      i++;
      j++;
    } else if (i < n && L[(i + 1) * w + j]! >= L[i * w + j + 1]!) i++;
    else {
      out.push(B[j]!);
      j++;
    }
  }
  return out.join('\n');
}

function indexById(seq: YAMLSeq, id: string): number {
  return seq.items.findIndex((item) => isMap(item) && scalarValue(item.get('id', true)) === id);
}

function scalarValue(v: unknown): unknown {
  return v && typeof v === 'object' && 'value' in v ? (v as { value: unknown }).value : v;
}

function toInt(v: unknown, field: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, 'INVALID_NUMBER', `"${field}" debe ser un entero ≥ 0`);
  return n;
}
