'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Cut, OptimizationResult, PinnedPlacement, Sheet, SheetAssignment, Stock } from '@/types';
import { MAX_LAYOUT_PARTS } from '@/lib/constants';

export function useOptimizer() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<(() => void) | null>(null);

  const cancel = useCallback(() => {
    pending.current?.();
    setBusy(false);
    setError('');
  }, []);

  useEffect(() => () => pending.current?.(), []);

  const optimize = useCallback((
    stocks: Stock[], cuts: Cut[], kerf: number, margin: number,
    pins: PinnedPlacement[] = [], assigned: SheetAssignment[] = [], previous: Sheet[] = [],
  ): Promise<OptimizationResult | null> => {
    cancel();
    if (cuts.reduce((sum, cut) => sum + cut.qty, 0) > MAX_LAYOUT_PARTS) {
      setError(`Split this job into layouts of up to ${MAX_LAYOUT_PARTS} parts.`);
      return Promise.resolve(null);
    }
    setBusy(true);
    return new Promise((resolve) => {
      let worker: Worker | undefined;
      function stop() {
        worker?.terminate();
        pending.current = null;
      }
      function fail() {
        stop();
        setBusy(false);
        setError('Could not calculate the layout. Check your inputs and try again.');
        resolve(null);
      }
      try {
        worker = new Worker(new URL('./optimizer.worker.ts', import.meta.url), { type: 'module' });
        pending.current = () => { stop(); resolve(null); };
        worker.onmessage = (event: MessageEvent<OptimizationResult>) => {
          stop();
          setBusy(false);
          resolve(event.data);
        };
        worker.onerror = fail;
        worker.onmessageerror = fail;
        worker.postMessage([stocks, cuts, kerf, 0, pins, assigned, margin, previous]);
      } catch {
        fail();
      }
    });
  }, [cancel]);

  return { optimize, busy, cancel, error };
}
