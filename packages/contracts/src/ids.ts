/** Id & trace helpers shared by core, agents and UI (works in Node ≥ 22 and browsers). */
const hex = (bytes: number) => {
  const a = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
};

/** e.g. newId('run') → "run_9f1c2a7b3d4e5f60" */
export const newId = (prefix: string) => `${prefix}_${hex(8)}`;
/** W3C trace-context ids. */
export const newTraceId = () => hex(16);
export const newSpanId = () => hex(8);
export const nowIso = () => new Date().toISOString();
