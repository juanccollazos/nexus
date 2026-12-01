/** Chaos-drill switch (settings.chaosNextIncident), shared by the top bar, the incident menu and the waiting state. */
import { useState } from 'react';
import clsx from 'clsx';
import { Flame } from 'lucide-react';
import { updateSettings } from '../store/live';
import { useNexus } from '../store/store';

export function useChaos() {
  const ready = useNexus((s) => !!s.settings);
  const on = useNexus((s) => !!s.settings?.chaosNextIncident);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      await updateSettings({ chaosNextIncident: !on });
    } catch (e) {
      console.warn('[nexus] no se pudo cambiar el simulacro de caos', e);
    } finally {
      setBusy(false);
    }
  };
  return { on, ready, busy, toggle };
}

export function SwitchTrack({ on }: { on: boolean }) {
  return (
    <span className={clsx('relative inline-block h-4 w-7 shrink-0 rounded-full transition-colors', on ? 'bg-orange-500' : 'bg-surface-4')} aria-hidden>
      <span className={clsx('absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all', on ? 'left-3.5' : 'left-0.5')} />
    </span>
  );
}

const TITLE = 'Aplica el simulacro de caos (RED hace un parche mínimo en la iteración 1) al próximo incidente; luego se desactiva solo.';

/** Top-bar variant. */
export function ChaosToggle() {
  const { on, ready, busy, toggle } = useChaos();
  return (
    <button
      type="button"
      disabled={!ready || busy}
      onClick={toggle}
      className={clsx(
        'flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50',
        on ? 'border-orange-500/50 bg-orange-500/12 text-orange-200' : 'border-line bg-surface-1 text-fg-muted hover:text-fg',
      )}
      role="switch"
      aria-checked={on}
      title={TITLE}
    >
      <Flame size={14} className={on ? 'text-orange-400' : 'text-fg-subtle'} />
      <span className="hidden 2xl:inline">Simulacro de caos en el próximo incidente</span>
      <span className="2xl:hidden">Caos próximo incidente</span>
      <SwitchTrack on={on} />
    </button>
  );
}

/** Full-width row (incident menu / waiting card): states what the NEXT incident will do. */
export function ChaosRow({ className, label = 'menu' }: { className?: string; label?: 'menu' | 'next' }) {
  const { on, ready, busy, toggle } = useChaos();
  return (
    <button
      type="button"
      disabled={!ready || busy}
      onClick={toggle}
      role="switch"
      aria-checked={on}
      title={TITLE}
      className={clsx(
        'flex w-full items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors disabled:opacity-50',
        on ? 'border-orange-500/50 bg-orange-500/10 hover:bg-orange-500/15' : 'border-line bg-surface-1 hover:border-line-strong',
        className,
      )}
    >
      <Flame size={15} className={clsx('shrink-0', on ? 'text-orange-400' : 'text-fg-subtle')} />
      <span className="min-w-0 flex-1">
        {label === 'next' ? (
          <span className="block text-xs text-fg-muted">
            Próximo incidente: <span className={clsx('font-semibold', on ? 'text-orange-200' : 'text-fg')}>{on ? 'con simulacro de caos' : 'sin caos'}</span>
          </span>
        ) : (
          <>
            <span className={clsx('block text-xs font-medium', on ? 'text-orange-200' : 'text-fg')}>Simulacro de caos {on ? 'activo' : 'inactivo'}</span>
            <span className="block text-[11px] leading-snug text-fg-subtle">
              {on ? 'RED hará un parche mínimo en la iteración 1 y QA lo rechazará.' : 'El próximo incidente se resuelve sin caos.'}
            </span>
          </>
        )}
      </span>
      <SwitchTrack on={on} />
    </button>
  );
}
