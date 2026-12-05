/** Tiny history-API router (no dependency): /workflow, /constructor[/:draftId], /agents, /comms, /brain, /runs, /runs/:id. */
import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
window.addEventListener('popstate', notify);

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
const getPath = () => window.location.pathname;
const getSearch = () => window.location.search;

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  const url = new URL(to, window.location.origin);
  if (url.pathname + url.search === window.location.pathname + window.location.search) return;
  if (opts.replace) window.history.replaceState(null, '', url.pathname + url.search);
  else window.history.pushState(null, '', url.pathname + url.search);
  notify();
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, getPath);
}
export function useSearchParams(): URLSearchParams {
  const s = useSyncExternalStore(subscribe, getSearch);
  return new URLSearchParams(s);
}

export type Route =
  | { name: 'workflow'; runId: string | null }
  | { name: 'builder'; draftId: string | null }
  | { name: 'agents' }
  | { name: 'comms' }
  | { name: 'brain' }
  | { name: 'runs' }
  | { name: 'run'; runId: string };

export function parseRoute(path: string): Route {
  const parts = path.split('/').filter(Boolean);
  switch (parts[0]) {
    case 'constructor':
      return { name: 'builder', draftId: parts[1] ? decodeURIComponent(parts[1]) : null };
    case 'agents':
      return { name: 'agents' };
    case 'comms':
      return { name: 'comms' };
    case 'brain':
      return { name: 'brain' };
    case 'runs':
      return parts[1] ? { name: 'run', runId: decodeURIComponent(parts[1]) } : { name: 'runs' };
    case 'workflow':
      return { name: 'workflow', runId: parts[1] ? decodeURIComponent(parts[1]) : null };
    default:
      return { name: 'workflow', runId: null };
  }
}

export function useRoute(): Route {
  return parseRoute(usePath());
}
