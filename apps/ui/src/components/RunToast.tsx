/** ~6 s toast when a new root run starts (incident or manual), with its chaos state and a «Ver» shortcut. */
import { useEffect } from 'react';
import clsx from 'clsx';
import { Eye, Flame, Play, Siren, X } from 'lucide-react';
import { navigate, useRoute } from '../lib/router';
import { actions, useNexus } from '../store/store';
import { ensureRun } from '../store/live';
import { Button } from './ui';

const TOAST_MS = 6000;

export function RunToast({ className, style }: { className?: string; style?: React.CSSProperties }) {
  const toast = useNexus((s) => s.runToast);
  const run = useNexus((s) => (s.runToast ? s.runs[s.runToast.runId] : undefined));
  const selectedRunId = useNexus((s) => s.selectedRunId);
  const route = useRoute();

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => actions.dismissRunToast(), Math.max(0, TOAST_MS - (Date.now() - toast.at)));
    return () => clearTimeout(t);
  }, [toast]);

  if (!toast || Date.now() - toast.at > TOAST_MS) return null;
  const chaos = run?.options?.chaos === true;
  const incident = run?.trigger.kind === 'event';
  const viewing = route.name === 'workflow' && selectedRunId === toast.runId;
  return (
    <div
      key={toast.runId}
      role="status"
      aria-live="polite"
      style={style}
      className={clsx(
        'pointer-events-auto z-30 w-[352px] max-w-[calc(100%-24px)] animate-slide-in-up rounded-xl border bg-surface-2/95 shadow-2xl shadow-black/60 backdrop-blur',
        chaos ? 'border-orange-500/45' : 'border-line-strong',
        className,
      )}
    >
      <div className="flex items-start gap-2.5 p-3">
        <span className={clsx('mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg', incident ? 'bg-red-500/15 text-red-300' : 'bg-accent/15 text-accent')}>
          {incident ? <Siren size={15} /> : <Play size={13} fill="currentColor" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[12.5px] font-semibold text-fg">{incident ? 'Nuevo incidente → ejecución iniciada' : 'Ejecución manual iniciada'}</div>
          {run?.title && (
            <div className="truncate text-[11.5px] text-fg-muted" title={run.title}>
              {run.title}
            </div>
          )}
          <div className="mt-1.5 flex items-center gap-2">
            <span
              className={clsx(
                'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-bold uppercase tracking-wide',
                chaos ? 'bg-orange-500/15 text-orange-300 ring-1 ring-orange-500/40' : 'bg-surface-3 text-fg-subtle',
              )}
            >
              <Flame size={11} /> caos {chaos ? 'activo' : 'inactivo'}
            </span>
            {!viewing && (
              <Button
                variant="primary"
                className="ml-auto py-1"
                onClick={() => {
                  actions.selectRun(toast.runId, true);
                  void ensureRun(toast.runId);
                  navigate('/workflow');
                  actions.dismissRunToast();
                }}
              >
                <Eye size={12} /> Ver
              </Button>
            )}
          </div>
        </div>
        <button onClick={() => actions.dismissRunToast()} className="rounded p-0.5 text-fg-subtle hover:bg-surface-3 hover:text-fg" aria-label="Cerrar aviso">
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
