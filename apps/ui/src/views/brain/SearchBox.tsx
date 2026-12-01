/** Debounced full-text search over the Brain (GET /api/brain/search) with a results dropdown. */
import { useEffect, useRef, useState } from 'react';
import { Loader, Search, X } from 'lucide-react';
import type { KGNode, SearchHit } from '@nexus/contracts';
import { api } from '../../lib/api';
import { kgTypeMeta } from '../../lib/meta';

export function SearchBox({ onPick }: { onPick: (node: KGNode) => void }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const text = q.trim();
    if (text.length < 2) {
      setHits([]);
      setErr(null);
      return;
    }
    let alive = true;
    setBusy(true);
    const t = setTimeout(() => {
      api
        .brainSearch(text)
        .then((h) => {
          if (!alive) return;
          setHits(h);
          setErr(null);
          setActive(0);
          setOpen(true);
        })
        .catch((e: Error) => alive && setErr(e.message))
        .finally(() => alive && setBusy(false));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q]);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  const pick = (h: SearchHit) => {
    onPick(h.node);
    setOpen(false);
  };

  return (
    <div ref={wrapRef} className="relative w-[300px]">
      <div className="flex items-center gap-2 rounded-lg border border-line bg-surface-1 px-2.5 py-1.5 focus-within:border-accent/60">
        {busy ? <Loader size={13} className="animate-spin text-fg-subtle" /> : <Search size={13} className="text-fg-subtle" />}
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onFocus={() => hits.length && setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setOpen(false);
            if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, hits.length - 1));
            if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
            if (e.key === 'Enter' && hits[active]) pick(hits[active]);
          }}
          placeholder="Buscar en el Brain (pricing, cupón, incidente…)"
          className="min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-faint focus:outline-none"
          aria-label="Buscar en el Company Brain"
        />
        {q && (
          <button onClick={() => (setQ(''), setHits([]))} className="text-fg-subtle hover:text-fg" aria-label="Limpiar búsqueda">
            <X size={12} />
          </button>
        )}
      </div>
      {open && q.trim().length >= 2 && (
        <div className="absolute right-0 top-full z-40 mt-1.5 max-h-[360px] w-[380px] animate-slide-in-up overflow-y-auto rounded-xl border border-line-strong bg-surface-2 p-1 shadow-2xl shadow-black/60">
          {err && <div className="px-2 py-2 text-xs text-red-300">{err}</div>}
          {!err && hits.length === 0 && !busy && <div className="px-2 py-3 text-xs text-fg-subtle">Sin resultados para “{q.trim()}”.</div>}
          {hits.map((h, i) => {
            const m = kgTypeMeta(h.node.type);
            return (
              <button
                key={h.node.id}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(h)}
                className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left ${i === active ? 'bg-surface-3' : ''}`}
              >
                <span className="mt-1 h-2 w-2 shrink-0 rounded-full" style={{ background: m.color }} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-xs font-medium text-fg">{h.node.label}</span>
                    <span className="shrink-0 text-[10px]" style={{ color: m.color }}>
                      {m.label}
                    </span>
                  </span>
                  <span className="block truncate font-mono text-[10px] text-fg-subtle">{h.snippet || h.node.key}</span>
                </span>
                <span className="shrink-0 font-mono text-[10px] tabular text-fg-faint">{h.score.toFixed(2)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
