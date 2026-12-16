'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export function useLayoutSave(id: string, initialRevision: string | undefined, payload: string | null) {
  const revision = useRef<string | undefined>(undefined);
  const [lastSaved, setLastSaved] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef<Promise<boolean> | null>(null);
  const latest = useRef(payload);
  useLayoutEffect(() => { latest.current = payload; }, [payload]);
  const isDirty = payload !== null && lastSaved !== null && payload !== lastSaved;

  useEffect(() => {
    if (!initialRevision || !payload || revision.current) return;
    revision.current = initialRevision;
    setLastSaved(payload);
  }, [initialRevision, payload]);

  const save = useCallback(async () => {
    if (!payload || !revision.current) return false;
    if (inFlight.current) return inFlight.current;
    if (!isDirty) return true;
    setSaving(true);
    setError('');
    const request = async () => {
      try {
        // A user can edit again while a save is in flight, then click Back to
        // parts. Everyone awaiting this promise needs the *latest* edit saved.
        let current = latest.current;
        while (current) {
          const response = await fetch(`/api/v1/projects/${id}?view=revision`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...JSON.parse(current), updatedAt: revision.current }),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data?.updatedAt)
            throw new Error(data?.error || 'Could not save this layout. Try saving again.');
          revision.current = data.updatedAt;
          setLastSaved(current);
          if (current === latest.current) break;
          current = latest.current;
        }
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not save the layout.');
        return false;
      } finally {
        setSaving(false);
        inFlight.current = null;
      }
    };
    return inFlight.current = request();
  }, [id, isDirty, payload]);

  useEffect(() => {
    if (!isDirty || saving || error) return;
    const timer = window.setTimeout(() => void save(), 1000);
    return () => window.clearTimeout(timer);
  }, [isDirty, saving, error, save]);

  useEffect(() => {
    if (!isDirty && !saving) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isDirty, saving]);

  return { save, saving, isDirty, error };
}
