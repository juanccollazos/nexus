import { lazy, Suspense, useEffect } from 'react';
import { Loader } from 'lucide-react';
import { Shell } from './components/shell/Shell';
import { navigate, useRoute } from './lib/router';
import { startLive } from './store/live';
import WorkflowView from './views/workflow/WorkflowView';

const AgentsView = lazy(() => import('./views/agents/AgentsView'));
const CommsView = lazy(() => import('./views/comms/CommsView'));
const BrainView = lazy(() => import('./views/brain/BrainView'));
const RunsView = lazy(() => import('./views/runs/RunsView'));
const RunDetailView = lazy(() => import('./views/runs/RunDetailView'));

let started = false;

export default function App() {
  const route = useRoute();
  useEffect(() => {
    if (window.location.pathname === '/' || window.location.pathname === '') navigate('/workflow', { replace: true });
    if (!started) {
      started = true;
      void startLive();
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
    default:
      view = <WorkflowView routeRunId={route.runId} />;
  }

  return (
    <Shell>
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center text-fg-subtle">
            <Loader className="animate-spin" size={18} />
          </div>
        }
      >
        {view}
      </Suspense>
    </Shell>
  );
}
