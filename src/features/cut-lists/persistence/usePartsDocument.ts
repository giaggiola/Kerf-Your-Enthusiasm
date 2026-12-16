'use client';

import { useEffect, useRef, useState } from 'react';
import {
  createCutList,
  documentFromProject,
  fetchProject,
  saveParts,
} from './repository';
import { openDraft, type Draft } from './drafts';
import { validateDocument, type Part } from '../domain/parts';

const emptyDraft: Draft = {
  document: { name: 'Untitled cut list', parts: [] },
  updatedAt: '',
  dirty: false,
};
const unavailable = 'Browser storage is unavailable. Save or download your changes before leaving.';

export function usePartsDocument(id?: string) {
  const [draft, setDraft] = useState(emptyDraft);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [storageError, setStorageError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState({ discard: false });
  const browser = useRef<ReturnType<typeof openDraft> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError('');
      setLoadFailed(false);
      try {
        // A failed request must leave the browser draft intact. In particular,
        // retrying a network failure is different from choosing the server copy.
        const project = id ? await fetchProject(id, controller.signal) : null;
        if (controller.signal.aborted) return;
        const saved = project ? {
          document: documentFromProject(project),
          updatedAt: project.updatedAt,
          dirty: false,
        } : emptyDraft;
        if (!reload.discard) {
          try {
            browser.current = openDraft(localStorage, id);
            setStorageError('');
          } catch {
            browser.current = null;
            setStorageError(unavailable);
          }
        }
        const local = browser.current?.draft;
        if (reload.discard) {
          try {
            browser.current?.clear(true);
            setStorageError('');
          } catch {
            setStorageError('Could not back up this draft. Download it before leaving.');
            return;
          }
        } else if (local) {
          setDraft(local);
          if (project && local.updatedAt !== project.updatedAt)
            setError(
              'The saved list changed while this browser had a draft. Download the draft before loading the saved version.',
            );
          return;
        }
        setDraft(saved);
      } catch (e) {
        if (!controller.signal.aborted) {
          setError(e instanceof Error ? e.message : 'Could not load this cut list.');
          // A refresh failure should not hide the open draft or its download.
          setLoadFailed(!reload.discard);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [id, reload]);

  useEffect(() => {
    if (loading || loadFailed || !draft.dirty || !browser.current) return;
    try {
      browser.current.write(draft);
      setStorageError('');
    } catch (e) {
      setStorageError(e instanceof Error && !(e instanceof DOMException) ? e.message : unavailable);
    }
  }, [draft, loading, loadFailed]);

  async function save(): Promise<string | null> {
    const error = validateDocument(draft.document);
    if (error) {
      setError(error);
      return null;
    }
    if (id && !draft.dirty) return id;
    setSaving(true);
    setError('');
    try {
      const saved = id
        ? { id, ...await saveParts(id, draft.document, draft.updatedAt) }
        : await createCutList(draft.document);
      if (!saved.id || !Number.isFinite(Date.parse(saved.updatedAt))) {
        throw new Error('Could not confirm the save. Your draft is still open.');
      }
      try {
        browser.current?.clear();
        setStorageError('');
      } catch {
        setStorageError('Saved online. A separate draft remains in this browser.');
      }
      setDraft({ ...draft, dirty: false, updatedAt: saved.updatedAt });
      return saved.id;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save this cut list.');
      return null;
    } finally {
      setSaving(false);
    }
  }

  function updatePart(part: Part) {
    setDraft((previous) => {
      const parts = previous.document.parts;
      return {
        ...previous,
        dirty: true,
        document: {
          ...previous.document,
          parts: parts.some((row) => row.id === part.id)
            ? parts.map((row) => row.id === part.id ? part : row)
            : [...parts, part],
        },
      };
    });
  }

  return {
    ...draft,
    loading,
    saving,
    error,
    storageError,
    loadFailed,
    change: (document: Draft['document']) =>
      setDraft((previous) => ({ ...previous, document, dirty: true })),
    save,
    retry: () => setReload({ discard: false }),
    reloadSaved: () => setReload({ discard: true }),
    updatePart,
    setError,
  };
}
