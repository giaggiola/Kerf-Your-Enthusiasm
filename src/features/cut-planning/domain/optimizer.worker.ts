import { optimizeCutsBest } from '@/lib/cut-optimizer';

// A single job owns the worker. Terminating it cancels even a synchronous search.
self.onmessage = (event: MessageEvent<Parameters<typeof optimizeCutsBest>>) => {
  self.postMessage(optimizeCutsBest(...event.data));
};
