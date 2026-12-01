/** Custom edges: dependency / inferred / conditional flow edges and the LOOP back-edge arc. */
import { memo } from 'react';
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from '@xyflow/react';
import { RotateCcw, Split } from 'lucide-react';

export type EdgeState = 'idle' | 'active' | 'done' | 'skipped' | 'failed';

export interface FlowEdgeData extends Record<string, unknown> {
  kind: 'dependency' | 'inferred';
  state: EdgeState;
  conditional: boolean;
  label?: string;
  /** Full condition expression, shown as tooltip of the (short) label. */
  title?: string;
  live: boolean;
}
export type FlowEdgeT = Edge<FlowEdgeData, 'flow'>;

export const EDGE_COLORS: Record<EdgeState, string> = {
  idle: '#3a4458',
  active: '#60a5fa',
  done: '#2f7a52',
  skipped: '#394152',
  failed: '#9a3b2b',
};

export const FlowEdge = memo(function FlowEdge(props: EdgeProps<FlowEdgeT>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd } = props;
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.32 });
  const state = data?.state ?? 'idle';
  const inferred = data?.kind === 'inferred';
  const color = EDGE_COLORS[state];
  const dash = state === 'active' ? '6 6' : state === 'skipped' ? '4 5' : inferred ? '1.5 5' : undefined;
  const width = state === 'active' ? 2.2 : inferred ? 1.4 : 1.8;
  return (
    <>
      {state === 'active' && <path d={path} fill="none" stroke={color} strokeOpacity={0.18} strokeWidth={8} />}
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        className={state === 'active' ? 'edge-animated' : undefined}
        style={{
          stroke: color,
          strokeWidth: width,
          strokeDasharray: dash,
          strokeLinecap: inferred ? 'round' : undefined,
          opacity: inferred && state === 'idle' ? 0.75 : 1,
        }}
      />
      {state === 'active' && (
        <circle r={3.5} fill="#bfdbfe">
          <animateMotion dur="1.4s" repeatCount="indefinite" path={path} />
        </circle>
      )}
      {data?.conditional && data.label && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan pointer-events-auto absolute flex items-center gap-1 rounded-md border px-1.5 py-[1px] font-mono text-[9.5px]"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              borderColor: state === 'skipped' ? '#394152' : 'color-mix(in srgb, #a78bfa 40%, transparent)',
              background: '#0d1119',
              color: state === 'skipped' ? '#6c768c' : '#c4b5fd',
              textDecoration: state === 'skipped' ? 'line-through' : undefined,
            }}
            title={data.title ? `Arista condicional — cuando: ${data.title}` : 'Arista condicional (when)'}
          >
            <Split size={9} />
            {data.label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

// ---------------------------------------------------------------------------------------------
export interface LoopEdgeData extends Record<string, unknown> {
  apexY: number;
  label: string;
  fired: boolean;
  flash: boolean;
  exhausted: boolean;
  live: boolean;
}
export type LoopEdgeT = Edge<LoopEdgeData, 'loop'>;

export const LoopEdge = memo(function LoopEdge(props: EdgeProps<LoopEdgeT>) {
  const { id, sourceX, sourceY, targetX, targetY, data } = props;
  const apex = data?.apexY ?? Math.min(sourceY, targetY) - 120;
  const base = (sourceY + targetY) / 2;
  const c = (apex - 0.25 * base) / 0.75;
  const path = `M ${sourceX} ${sourceY} C ${sourceX} ${c}, ${targetX} ${c}, ${targetX} ${targetY}`;
  const midX = (sourceX + targetX) / 2;
  const fired = !!data?.fired;
  const flash = !!data?.flash;
  const color = data?.exhausted ? '#f97316' : '#f59e0b';
  const markerId = `loop-arrow-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <>
      <defs>
        <marker id={markerId} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill={color} fillOpacity={fired ? 1 : 0.55} />
        </marker>
      </defs>
      {(fired || flash) && <path d={path} fill="none" stroke={color} strokeOpacity={flash ? 0.35 : 0.12} strokeWidth={flash ? 12 : 7} style={{ transition: 'stroke-opacity .6s, stroke-width .6s' }} />}
      <path
        id={id}
        d={path}
        fill="none"
        stroke={color}
        strokeOpacity={fired ? 1 : 0.45}
        strokeWidth={fired ? 2.2 : 1.6}
        strokeDasharray="7 6"
        markerEnd={`url(#${markerId})`}
        className={fired ? 'edge-loop-anim' : undefined}
      />
      {flash && (
        <circle r={5} fill="#fde68a">
          <animateMotion dur="1.1s" repeatCount="3" path={path} />
        </circle>
      )}
      <EdgeLabelRenderer>
        <div
          className="nodrag nopan pointer-events-auto absolute flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-semibold shadow-lg shadow-black/40"
          style={{
            transform: `translate(-50%, -50%) translate(${midX}px, ${apex}px)`,
            color: fired ? '#fde68a' : '#d6a64a',
            borderColor: `color-mix(in srgb, ${color} ${fired ? 70 : 35}%, transparent)`,
            background: fired ? 'color-mix(in srgb, #f59e0b 16%, #0b0f17)' : '#0b0f17',
            transition: 'all .4s',
          }}
          title="Back-edge de control (loop): al cumplirse la condición se reinicia la región desde el nodo destino"
        >
          <RotateCcw size={12} className={flash ? 'animate-spin' : undefined} />
          {data?.label}
        </div>
      </EdgeLabelRenderer>
    </>
  );
});

export const edgeTypes = { flow: FlowEdge, loop: LoopEdge };
