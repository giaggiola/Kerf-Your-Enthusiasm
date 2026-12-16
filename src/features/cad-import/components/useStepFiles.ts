'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { UnitSystem } from '@/types';
import { checked, mapBodies, WorkspaceSaves } from '../domain/requests';
import {
  buildSession,
  openSource,
  type SessionData,
  type StoredProjectStepFile,
  type StepBody,
} from '../domain/step';

interface ProjectStepWorkspaceResponse {
  name?: string;
  units?: UnitSystem | null;
  stepActiveFileId?: string | null;
  stepFiles?: StoredProjectStepFile[];
}

function displayUnit(fallback: UnitSystem) {
  try {
    const stored = JSON.parse(localStorage.getItem('kerf-parts-display-unit') ?? 'null');
    if (stored === 'in' || stored === 'mm') return stored as UnitSystem;
  } catch {
    // Private browsing may block localStorage.
  }
  return fallback;
}

export function useStepFiles(id: string) {
  const router = useRouter();
  const [saves] = useState(() => new WorkspaceSaves(id));
  const [sessions, setSessions] = useState<SessionData[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [projectName, setProjectName] = useState('Project');
  const [projectUnits, setProjectUnits] = useState<UnitSystem>('in');
  const [units, setUnits] = useState<UnitSystem>('in');
  const [restoring, setRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState('');
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [saveError, setSaveError] = useState('');
  const activeSession = sessions[activeIdx];
  const fileId = activeSession?.stepFileId;

  const updateActiveSession = useCallback(
    (patch: Partial<SessionData> | ((s: SessionData) => Partial<SessionData>)) => {
      setSessions(previous => previous.map(session => {
        if (session.stepFileId !== fileId) return session;
        const changes = typeof patch === 'function' ? patch(session) : patch;
        return changes === session ? session : { ...session, ...changes };
      }));
    },
    [fileId],
  );

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function restore() {
      try {
        const response = await fetch(`/api/v1/projects/${id}`, { signal });
        if (signal.aborted) return;
        if (response.status === 404) {
          router.replace('/cut-list');
          return;
        }
        await checked(response, 'Could not open this project');
        const data: ProjectStepWorkspaceResponse = await response.json();
        const files = [...(data.stepFiles ?? [])].sort((a, b) => a.sortOrder - b.sortOrder);
        const restored = await mapBodies(files, async file => {
          if (!file.sessionId || signal.aborted) return null;
          try {
            const res = await checked(await fetch(`/api/v1/step/${file.sessionId}/bodies`, { signal }), 'Model unavailable');
            return buildSession(file, (await res.json()).bodies);
          } catch {
            return null;
          }
        });
        if (signal.aborted) return;
        const params = new URLSearchParams(window.location.search);
        const available = restored.filter(session => session !== null).map(session => openSource(session, params));
        const requested = [params.get('file'), data.stepActiveFileId];
        const index = requested.map(key => available.findIndex(s => s.stepFileId === key)).find(i => i >= 0);
        const active = index ?? Math.max(0, available.length - 1);
        // Loading a project, even partially, is read-only.
        saves.restored(available, available[active]?.stepFileId);
        setUnavailable(files.filter((_, i) => !restored[i]).map(file => file.filename));
        setProjectName(data.name?.trim() || 'Project');
        setProjectUnits(data.units ?? 'in');
        setUnits(displayUnit(data.units ?? 'in'));
        setSessions(available);
        setActiveIdx(active);
      } catch (error) {
        if (!signal.aborted) setRestoreError(error instanceof Error ? error.message : 'Could not load this project.');
      } finally {
        if (!signal.aborted) setRestoring(false);
      }
    }
    void restore();
    return () => controller.abort();
  }, [id, router, saves]);

  const save = useCallback(async () => {
    try {
      await saves.save(sessions, fileId);
      setSaveError('');
      return true;
    } catch {
      setSaveError('Changes to your STEP selections have not been saved.');
      return false;
    }
  }, [saves, sessions, fileId]);

  const pending = useRef<(() => Promise<boolean>) | null>(null);
  useEffect(() => () => { void pending.current?.(); }, []);
  useEffect(() => {
    pending.current = null;
    if (!saves.dirty(sessions, fileId)) return;
    pending.current = save;
    const timer = window.setTimeout(() => {
      pending.current = null;
      void save();
    }, 350);
    function warn(event: BeforeUnloadEvent) {
      if (saves.dirty(sessions, fileId)) event.preventDefault();
    }
    window.addEventListener('beforeunload', warn);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('beforeunload', warn);
    };
  }, [sessions, fileId, saves, save]);

  async function upload(file: File) {
    const fd = new FormData();
    fd.append('file', file);
    const res = await checked(await fetch(`/api/v1/projects/${id}/step-files`, { method: 'POST', body: fd }), 'Upload failed');
    const data: StoredProjectStepFile & { bodies: StepBody[] } = await res.json();
    return buildSession(data, data.bodies);
  }

  async function remove(idx: number) {
    const target = sessions[idx];
    if (!target || !await save()) return;
    await checked(await fetch(`/api/v1/projects/${id}/step-files/${target.stepFileId}`, {
      method: 'DELETE',
    }), 'Delete failed');
    setSessions(previous => previous.filter(s => s.stepFileId !== target.stepFileId));
    setActiveIdx(current => current >= idx ? Math.max(0, current - 1) : current);
  }

  return {
    projectName, projectUnits, units, setUnits,
    sessions, setSessions, activeIdx, setActiveIdx, activeSession, updateActiveSession,
    restoring, restoreError, unavailable, saveError, save, upload, remove,
  };
}
