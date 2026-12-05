import {
  Bot,
  BrainCircuit,
  Cog,
  Diamond,
  DraftingCompass,
  FlaskConical,
  Hexagon,
  Layers,
  Radar,
  ScanSearch,
  Shield,
  ShieldCheck,
  Wrench,
  type LucideIcon,
} from 'lucide-react';

/** lucide icon names used by agent cards (profile.icon) and pseudo participants. */
const ICONS: Record<string, LucideIcon> = {
  'scan-search': ScanSearch,
  wrench: Wrench,
  'flask-conical': FlaskConical,
  'brain-circuit': BrainCircuit,
  brain: BrainCircuit,
  'shield-check': ShieldCheck,
  shield: Shield,
  bot: Bot,
  hexagon: Hexagon,
  radar: Radar,
  cog: Cog,
  diamond: Diamond,
  layers: Layers,
  'drafting-compass': DraftingCompass,
};

export function iconFor(name: string | null | undefined): LucideIcon {
  return (name && ICONS[name]) || Bot;
}

export function DynIcon({ name, className, size = 16, style }: { name: string | null | undefined; className?: string; size?: number; style?: React.CSSProperties }) {
  const I = iconFor(name);
  return <I className={className} size={size} style={style} aria-hidden />;
}
