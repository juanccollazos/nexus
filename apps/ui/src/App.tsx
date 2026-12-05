import { lazy, Suspense, useEffect } from 'react';
import { Loader } from 'lucide-react';
import { Shell } from './components/shell/Shell';
import { navigate, useRoute } from './lib/router';
import { startLive } from './store/live';
import WorkflowView from './views/workflow/WorkflowView';

// Heavy views are code-split (Brain pulls cytoscape + fcose); the Workflow view (landing) stays in the main chunk.
const loaders = {
  agents: () => import('./views/agents/AgentsView'),
  comms: () => import('./views/comms/CommsView'),
  brain: () => import('./views/brain/BrainView'),
  runs: () => import('./views/runs/RunsView'),
  run: () => import('./views/runs/RunDetailView'),
  builder: () => import('./views/builder/BuilderView'),
};
const AgentsView = lazy(loaders.agents);
const CommsView = lazy(loaders.comms);
const BrainView = lazy(loaders.brain);
const RunsView = lazy(loaders.runs);
const RunDetailView = lazy(loaders.run);
const BuilderView = lazy(loaders.builder);

/** Warm the split chunks once the app is idle so navigating during the demo never shows a spinner. */
function prefetchViews() {
  const idle = (cb: () => void) =>
    'requestIdleCallback' in window ? window.requestIdleCallback(cb, { timeout: 5000 }) : setTimeout(cb, 2500);
  idle(() => {
    for (const load of Object.values(loaders)) void load().catch(() => undefined);
  });
}

function ViewFallback() {
  return (
    <div className="flex h-full animate-fade-in items-center justify-center gap-2 text-xs text-fg-subtle" role="status">
      <Loader className="animate-spin text-accent" size={16} />
      Cargando vista…
    </div>
  );
}

let started = false;

export default function App() {
  const route = useRoute();
  useEffect(() => {
    if (window.location.pathname === '/' || window.location.pathname === '') navigate('/workflow', { replace: true });
    if (!started) {
      started = true;
      void startLive().finally(prefetchViews);
    }
  }, []);

  let view: React.ReactNode;
  switch (route.name) {
    case 'agents':
      view = <AgentsView />;
      break;
    case 'comms':
      view = <CommsView />;
      break;
    case 'brain':
      view = <BrainView />;
      break;
    case 'runs':
      view = <RunsView />;
      break;
    case 'run':
      view = <RunDetailView runId={route.runId} />;
      break;
    case 'builder':
      view = <BuilderView draftId={route.draftId} />;
      break;
    default:
      view = <WorkflowView routeRunId={route.runId} />;
  }

  return (
    <Shell>
      <Suspense fallback={<ViewFallback />}>
        {view}
      </Suspense>
    </Shell>
  );
}
