/** Custom React Flow nodes: agent, system (gear), condition (diamond), gate (shield/lock), subworkflow group. */
import { memo } from 'react';
import clsx from 'clsx';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { Check, Cog, Hourglass, Layers, Lock, LockOpen, RotateCcw, ShieldCheck, X } from 'lucide-react';
import type { GraphNode, NodeRunView } from '@nexus/contracts';
import { statusMeta, type Identity } from '../../lib/meta';
import { elapsedMs, fmtCost, fmtDuration } from '../../lib/format';
import type { GateInfo } from '../../store/store';
import { DynIcon } from '../../components/icons';
import { useNow } from '../../components/ui';

export interface FlowNodeData extends Record<string, unknown> {
  g: GraphNode;
  run: NodeRunView | null;
  identity: Identity | null;
  flash: boolean;
  gate: GateInfo | null;
  live: boolean;
  w: number;
  h: number;
  dim: boolean;
  /** Workflow builder preview: what the draft did to this node (ring + chip). */
  flag?: NodeFlag | null;
}
export type FlowNode = Node<FlowNodeData>;

export type NodeFlag = 'added' | 'modified' | 'missing' | 'error';
export const NODE_FLAG_META: Record<NodeFlag, { label: string; color: string }> = {
  added: { label: 'nuevo', color: '#22c55e' },
  modified: { label: 'modificado', color: '#38bdf8' },
  missing: { label: 'faltante', color: '#f59e0b' },
  error: { label: 'error', color: '#ef4444' },
};

/** Wraps a node renderer with the builder flag overlay (no effect when `data.flag` is empty). */
function withFlag(Inner: React.ComponentType<NodeProps<FlowNode>>) {
  return memo(function Flagged(props: NodeProps<FlowNode>) {
    const f = props.data.flag;
    if (!f) return <Inner {...props} />;
    const m = NODE_FLAG_META[f];
    return (
      <>
        <Inner {...props} />
        <div
          className={clsx('pointer-events-none absolute -inset-[5px] rounded-[15px] border-2', f === 'missing' && 'border-dashed')}
          style={{ borderColor: m.color, boxShadow: `0 0 18px -6px ${m.color}` }}
        />
        <span
          className="pointer-events-none absolute -top-2.5 right-3 rounded-md px-1.5 py-[1px] text-[10px] font-bold uppercase tracking-wide"
          style={{ background: `color-mix(in srgb, ${m.color} 22%, #0d1119)`, color: m.color, boxShadow: `inset 0 0 0 1px ${m.color}` }}
        >
          {m.label}
        </span>
      </>
    );
  });
}

function Handles() {
  return (
    <>
      <Handle type="target" position={Position.Left} id="t" isConnectable={false} />
      <Handle type="source" position={Position.Right} id="s" isConnectable={false} />
      <Handle type="source" position={Position.Top} id="loop-s" isConnectable={false} />
      <Handle type="target" position={Position.Top} id="loop-t" isConnectable={false} />
    </>
  );
}

function useElapsed(run: NodeRunView | null): number | null {
  const running = run?.status === 'running' || run?.status === 'waiting';
  const now = useNow(1000, running);
  if (!run) return null;
  if (run.durationMs != null && !running) return run.durationMs;
  return elapsedMs(run.startedAt, run.endedAt, now);
}

function StatusLine({ run, live, accent }: { run: NodeRunView | null; live: boolean; accent?: string }) {
  const elapsed = useElapsed(run);
  if (!live) return null;
  const m = statusMeta(run?.status);
  return (
    <div className="flex items-center justify-between gap-2">
      <span
        className="inline-flex items-center gap-1.5 rounded-full px-1.5 py-[1px] text-[10.5px] font-medium"
        style={{ color: m.color, background: `color-mix(in srgb, ${m.color} 14%, transparent)` }}
      >
        <span className="relative inline-flex h-1.5 w-1.5">
          {m.live && <span className="absolute inset-0 animate-ping rounded-full" style={{ background: accent ?? m.color }} />}
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full" style={{ background: m.color }} />
        </span>
        {m.label}
      </span>
      <span className="flex items-center gap-2 font-mono text-[10px] tabular text-fg-subtle">
        {elapsed != null && <span>{fmtDuration(elapsed)}</span>}
        {run && run.llm.costUsd > 0 && <span className="text-indigo-300/80">{fmtCost(run.llm.costUsd)}</span>}
      </span>
    </div>
  );
}

function IterBadge({ run }: { run: NodeRunView | null }) {
  if (!run || run.iteration <= 1) return null;
  return (
    <span className="glow-pop inline-flex items-center gap-0.5 rounded-md bg-amber-500/18 px-1.5 py-[1px] text-[10px] font-bold text-amber-300 ring-1 ring-amber-500/40">
      <RotateCcw size={9} strokeWidth={3} />
      iter {run.iteration}
    </span>
  );
}

function ringStyle(run: NodeRunView | null, accent: string, live: boolean): React.CSSProperties {
  const m = statusMeta(run?.status);
  const ring = run?.status === 'waiting' ? m.color : accent;
  const border = !live ? '#2a3346' : run?.status === 'pending' || !run ? '#2a3346' : `color-mix(in srgb, ${m.color} 65%, #2a3346)`;
  return {
    ['--ring' as string]: ring,
    borderColor: border,
    borderStyle: run?.status === 'skipped' ? 'dashed' : 'solid',
  };
}

const baseCard =
  'nx-node relative h-full w-full rounded-xl border bg-surface-1/95 shadow-[0_8px_24px_-12px_rgba(0,0,0,0.7)] transition-[border-color,opacity,transform] duration-300';

// ---------------------------------------------------------------------------------------------
export const AgentNode = memo(function AgentNode({ data }: NodeProps<FlowNode>) {
  const { g, run, identity, flash, live, dim } = data;
  const color = identity?.color ?? '#94a3b8';
  const st = run?.status;
  const active = st === 'running' || st === 'waiting';
  return (
    <div
      className={clsx(baseCard, 'overflow-hidden', active && 'ring-pulse', flash && 'reset-flash', dim && 'opacity-35', (st === 'skipped' || st === 'cancelled') && 'opacity-55')}
      style={ringStyle(run, color, live)}
    >
      <Handles />
      <div className="absolute inset-y-0 left-0 w-1" style={{ background: color }} />
      <div
        className="pointer-events-none absolute inset-0 opacity-60"
        style={{ background: `radial-gradient(120% 80% at 0% 0%, color-mix(in srgb, ${color} ${active ? 22 : 10}%, transparent), transparent 60%)` }}
      />
      <div className="relative flex h-full flex-col gap-1.5 py-2.5 pl-3.5 pr-3">
        <div className="flex items-center gap-2">
          <span
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
            style={{ background: `color-mix(in srgb, ${color} 18%, #0d1119)`, color, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 45%, transparent)` }}
          >
            <DynIcon name={identity?.icon} size={15} />
          </span>
          <div className="min-w-0 flex-1 leading-tight">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-bold tracking-wide" style={{ color }}>
                {identity?.name ?? 'Sin agente'}
              </span>
              <IterBadge run={run} />
            </div>
            <div className="truncate text-[13px] font-semibold text-fg">{g.name}</div>
          </div>
        </div>
        <div className="truncate font-mono text-[10px] text-fg-subtle">{g.skill}</div>
        <StatusLine run={run} live={live} accent={color} />
        {live && (
          <div className={clsx('h-[15px] truncate text-[10.5px]', active ? 'shimmer-text' : 'text-fg-subtle')}>
            {active ? (run?.progress ?? 'Trabajando…') : st === 'failed' ? <span className="text-red-300">{run?.error}</span> : st === 'completed' ? run?.summary : ''}
          </div>
        )}
        {!live && g.description && <div className="line-clamp-2 text-[10.5px] leading-snug text-fg-subtle">{g.description}</div>}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------------------------
export const SystemNode = memo(function SystemNode({ data }: NodeProps<FlowNode>) {
  const { g, run, flash, live, dim } = data;
  const st = run?.status;
  const active = st === 'running' || st === 'waiting';
  const m = statusMeta(st);
  return (
    <div className={clsx(baseCard, active && 'ring-pulse', flash && 'reset-flash', dim && 'opacity-35', st === 'skipped' && 'opacity-55')} style={ringStyle(run, m.color, live)}>
      <Handles />
      <div className="flex h-full flex-col justify-center gap-1 px-3 py-2">
        <div className="flex items-center gap-2">
          <Cog size={15} className={clsx('shrink-0 text-slate-400', active && 'animate-spin-slow text-sky-300')} />
          <span className="truncate text-[12.5px] font-semibold text-fg">{g.name}</span>
          <IterBadge run={run} />
        </div>
        <div className="truncate font-mono text-[10px] text-fg-subtle">{g.uses}</div>
        <StatusLine run={run} live={live} />
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------------------------
export const ConditionNode = memo(function ConditionNode({ data }: NodeProps<FlowNode>) {
  const { g, run, flash, live, dim } = data;
  const st = run?.status;
  const out = run?.output as { result?: boolean } | null | undefined;
  const result = st === 'completed' ? out?.result : undefined;
  const color = result === true ? '#22c55e' : result === false ? '#f59e0b' : statusMeta(st).color;
  const active = st === 'running';
  return (
    <div className={clsx('nx-node relative flex h-full w-full flex-col items-center', dim && 'opacity-35')}>
      <Handle type="target" position={Position.Left} id="t" isConnectable={false} style={{ top: 38 }} />
      <Handle type="source" position={Position.Right} id="s" isConnectable={false} style={{ top: 38 }} />
      <Handle type="source" position={Position.Top} id="loop-s" isConnectable={false} />
      <Handle type="target" position={Position.Top} id="loop-t" isConnectable={false} />
      <div className="relative mt-[6px] h-[64px] w-[64px]">
        <div
          className={clsx('absolute inset-[9px] rotate-45 rounded-[10px] border-2 bg-surface-1 transition-colors duration-300', active && 'ring-pulse', flash && 'reset-flash')}
          style={{ borderColor: live && st && st !== 'pending' ? color : '#3a4458', ['--ring' as string]: color, background: `color-mix(in srgb, ${color} ${result !== undefined ? 16 : 4}%, #0d1119)` }}
        />
        <div className="absolute inset-0 flex items-center justify-center" style={{ color }}>
          {result === true ? <Check size={20} strokeWidth={3} /> : result === false ? <X size={20} strokeWidth={3} /> : <span className="text-[17px] font-bold">?</span>}
        </div>
      </div>
      <div className="mt-1.5 max-w-full px-1 text-center text-[11.5px] font-semibold leading-tight text-fg">{g.name}</div>
      {live && (
        <div className="mt-0.5 text-[10px] font-medium" style={{ color }}>
          {result === true ? 'Sí · continuar' : result === false ? 'No · reintentar' : statusMeta(st).label}
          {run && run.iteration > 1 && <span className="ml-1 text-amber-300">· iter {run.iteration}</span>}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------------------------
export const GateNode = memo(function GateNode({ data }: NodeProps<FlowNode>) {
  const { g, run, flash, live, dim, gate } = data;
  const st = run?.status;
  const out = run?.output as { allowed?: boolean } | null | undefined;
  const allowed = gate?.allowed ?? (st === 'completed' ? (out?.allowed ?? true) : st === 'blocked' ? false : undefined);
  const m = statusMeta(st);
  const color = allowed === true ? '#22c55e' : allowed === false ? '#f97316' : st === 'waiting' ? '#f59e0b' : '#a78bfa';
  const active = st === 'running' || st === 'waiting';
  return (
    <div className={clsx(baseCard, active && 'ring-pulse', flash && 'reset-flash', dim && 'opacity-35')} style={ringStyle(run, color, live)}>
      <Handles />
      <div className="flex h-full flex-col justify-center gap-1 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md" style={{ color, background: `color-mix(in srgb, ${color} 16%, transparent)` }}>
            {allowed === true ? <LockOpen size={13} /> : allowed === false ? <Lock size={13} /> : st === 'waiting' ? <Hourglass size={13} /> : <ShieldCheck size={13} />}
          </span>
          <span className="truncate text-[12.5px] font-semibold text-fg">{g.name}</span>
        </div>
        <div className="truncate font-mono text-[10px] text-fg-subtle">gate · {g.gate}</div>
        {live && (
          <div className="flex items-center justify-between">
            <span className="text-[10.5px] font-semibold" style={{ color: allowed === undefined ? m.color : color }}>
              {allowed === true ? 'Permitido · token emitido' : allowed === false ? 'Denegado' : st === 'waiting' ? 'Esperando aprobación…' : m.label}
            </span>
          </div>
        )}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------------------------
export const GroupNode = memo(function GroupNode({ data }: NodeProps<FlowNode>) {
  const { g, run, flash, live, dim } = data;
  const st = run?.status;
  const m = statusMeta(st);
  const active = st === 'running' || st === 'waiting';
  return (
    <div
      className={clsx('nx-node relative h-full w-full rounded-2xl border-2 transition-colors duration-300', flash && 'reset-flash', dim && 'opacity-35', st === 'skipped' && 'opacity-55')}
      style={{
        borderStyle: 'dashed',
        borderColor: live && st && st !== 'pending' ? `color-mix(in srgb, ${m.color} 55%, transparent)` : '#2f3a50',
        background: active ? 'rgba(59,130,246,0.045)' : 'rgba(148,163,184,0.03)',
      }}
    >
      <Handles />
      <div className="flex items-center gap-2 px-3 pt-2.5">
        <Layers size={14} className="shrink-0 text-indigo-300" />
        <span className="min-w-0 truncate text-[12.5px] font-semibold text-fg">{g.name}</span>
      </div>
      <div className="flex items-center justify-between gap-2 px-3 pt-0.5">
        <span className="truncate font-mono text-[10px] text-fg-subtle">subworkflow · {g.workflowRef}</span>
        {live && (
          <span className="flex shrink-0 items-center gap-1 text-[10.5px] font-medium" style={{ color: m.color }}>
            {active && <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: m.color }} />}
            {m.label}
          </span>
        )}
      </div>
    </div>
  );
});

export const nodeTypes = {
  agent: withFlag(AgentNode),
  system: withFlag(SystemNode),
  condition: withFlag(ConditionNode),
  gate: withFlag(GateNode),
  subworkflow: GroupNode,
};
