/** Mock mode: `?mock=1` enables the in-browser simulator (persisted for the tab), `?mock=0` disables it. */
let cached: boolean | null = null;

export function isMockMode(): boolean {
  if (cached !== null) return cached;
  try {
    const p = new URLSearchParams(window.location.search).get('mock');
    if (p === '1' || p === 'true') sessionStorage.setItem('nexus.mock', '1');
    else if (p === '0' || p === 'false') sessionStorage.removeItem('nexus.mock');
    cached = sessionStorage.getItem('nexus.mock') === '1';
  } catch {
    cached = new URLSearchParams(window.location.search).get('mock') === '1';
  }
  return cached;
}
