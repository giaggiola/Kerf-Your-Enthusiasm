'use client';

import { useEffect, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSession } from '@/lib/auth-client';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import type { UnitSystem } from '@/types';
import { MAX_LAYOUT_PARTS } from '@/lib/constants';
import { partToStorage, sourceQuery, type Part } from '../domain/parts';
import { usePartsDocument } from '../persistence/usePartsDocument';
import { PartEditor } from './PartEditor';
import { PartsTable } from './PartsTable';

export function PartsWorkspace({ id }: { id?: string }) {
  const router = useRouter();
  const { data: session, isPending } = useSession();
  const state = usePartsDocument(id);
  const [units, setUnits] = useLocalStorage<UnitSystem>(
    'kerf-parts-display-unit',
    'mm',
  );
  const [editor, setEditor] = useState<Part | null>(null);
  const [tableBlocked, setTableBlocked] = useState(false);
  const [editing, setEditing] = useState(false);
  const [navigating, startTransition] = useTransition();
  const busy = state.saving || navigating;
  const blocked = busy || isPending || tableBlocked;
  const unsaved = state.dirty || tableBlocked || editing;
  useEffect(() => {
    if (!unsaved) return;
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [unsaved]);
  const [removed, setRemoved] = useState<{ part: Part; index: number } | null>(
    null,
  );
  const count = state.document.parts.reduce(
    (sum, part) => sum + part.quantity,
    0,
  );

  async function saveAndOpen(
    destination: 'parts' | 'step' | 'layout',
    source?: Part['source'],
  ) {
    if (blocked) return;
    if (!session) {
      if (!id && destination === 'layout') {
        if (count > MAX_LAYOUT_PARTS) {
          state.setError(`Split this cut list into layouts of up to ${MAX_LAYOUT_PARTS} pieces.`);
          return;
        }
        try {
          localStorage.setItem(
            'kerf-your-enthusiasm-cuts',
            JSON.stringify(
              state.document.parts.map((part, index) => ({
                ...partToStorage(part, 'in'),
                id: index + 1,
              })),
            ),
          );
          window.dispatchEvent(new CustomEvent('kerf-local-storage', {
            detail: { key: 'kerf-your-enthusiasm-cuts' },
          }));
          startTransition(() => router.push('/cut-list/layout'));
        } catch {
          state.setError(
            'Browser storage is unavailable. Log in to save this cut list.',
          );
        }
      } else {
        if (state.dirty && state.storageError) {
          state.setError('Download this draft before logging in. The browser could not keep a copy.');
          return;
        }
        const callback = id ? `/projects/${id}` : '/cut-list/new';
        startTransition(() => router.push(`/login?callbackUrl=${encodeURIComponent(callback)}`));
      }
      return;
    }
    const savedId = await state.save();
    if (!savedId) return;
    // Once saved, the server no longer has the deleted row's CAD references.
    setRemoved(null);
    if (id && destination === 'parts') return;
    const path = `/projects/${savedId}${destination === 'parts' ? '' : `/${destination}`}${sourceQuery(source)}`;
    startTransition(() => id ? router.push(path) : router.replace(path));
  }

  function remove(part: Part) {
    setRemoved({
      part,
      index: state.document.parts.findIndex((row) => row.id === part.id),
    });
    state.change({
      ...state.document,
      parts: state.document.parts.filter((row) => row.id !== part.id),
    });
  }
  function undoRemove() {
    if (!removed) return;
    const parts = [...state.document.parts];
    parts.splice(removed.index, 0, removed.part);
    state.change({ ...state.document, parts });
    setRemoved(null);
  }
  function downloadDraft() {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(state.document, null, 2)], {
        type: 'application/json',
      }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kerf-parts-draft.json';
    a.click();
    URL.revokeObjectURL(url);
  }

  if (state.loading)
    return (
      <p className="parts-loading" role="status">
        Loading cut list…
      </p>
    );
  if (state.loadFailed)
    return (
      <div className="parts-page">
        <p role="alert">{state.error}</p>
        <button className="parts-text-button" onClick={state.retry}>
          Try again
        </button>
        <Link className="parts-back" href="/cut-list">
          ← Cut lists
        </Link>
      </div>
    );

  return (
    <div className="parts-page">
      <Link href="/cut-list" className="parts-back">
        ← Cut lists
      </Link>
      <header className="parts-page-header">
        <div className="parts-title-wrap">
          <h1>
            <input
              className="parts-title"
              aria-label="Cut list name"
              placeholder="Cut list name"
              value={state.document.name}
              maxLength={200}
              disabled={busy}
              onChange={(e) =>
                state.change({ ...state.document, name: e.target.value })
              }
            />
          </h1>
          <span className="parts-save-status" role="status">
            {state.saving ? 'Saving…' : tableBlocked || editing ? 'Editing' : state.dirty || !id ? 'Draft' : 'Saved'}
            {' · '}{count} {count === 1 ? 'piece' : 'pieces'}
          </span>
        </div>
        <div className="parts-header-actions">
          {(unsaved || !id) && (
            <button
              type="button"
              className="parts-text-button"
              disabled={blocked}
              onClick={() => void saveAndOpen('parts')}
            >
              {session ? 'Save' : 'Log in to save'}
            </button>
          )}
          <button
            type="button"
            className="app-button-primary"
            disabled={blocked || !state.document.parts.length}
            onClick={() => void saveAndOpen('layout')}
          >
            Open layout →
          </button>
        </div>
      </header>
      {(state.error || state.storageError) && (
        <div className="parts-notice" role="alert">
          {state.error && <p>{state.error}</p>}
          {state.storageError && <p>{state.storageError}</p>}
          <button className="parts-text-button" onClick={downloadDraft}>
            Download draft
          </button>
          {id && !state.storageError && (
            <button
              className="parts-text-button"
              disabled={busy || tableBlocked}
              onClick={() => {
                setRemoved(null);
                state.reloadSaved();
              }}
            >
              Load saved version
            </button>
          )}
        </div>
      )}
      <section aria-labelledby="parts-heading">
        <div className="parts-toolbar">
          <div className="parts-toolbar-title">
            <h2 id="parts-heading">Parts</h2>
            <div
              className="parts-units"
              role="group"
              aria-label="Dimension units"
            >
              {(['mm', 'in'] as UnitSystem[]).map((unit) => (
                <button
                  type="button"
                  key={unit}
                  aria-pressed={units === unit}
                  disabled={busy || tableBlocked}
                  onClick={() => setUnits(unit)}
                >
                  {unit}
                </button>
              ))}
            </div>
          </div>
          <div className="parts-toolbar-actions">
            <button
              type="button"
              className="app-button-secondary"
              disabled={blocked}
              onClick={() => void saveAndOpen('step')}
            >
              Import 3D
            </button>
          </div>
        </div>
        <PartsTable
          key={`${id ?? 'new'}:${state.updatedAt}`}
          parts={state.document.parts}
          units={units}
          disabled={busy}
          onEdit={setEditor}
          onChange={state.updatePart}
          onRemove={remove}
          onBlockedChange={setTableBlocked}
          onEditing={setEditing}
        />
        <div className="parts-table-footer">
          <span className="parts-keyboard-help">
            {units === 'in' ? 'Use decimals or fractions, e.g. 1 1/2. ' : ''}
            Tab moves between fields. Enter applies an edit. Esc cancels it.
          </span>
          {removed && (
            <span className="parts-undo" role="status">
              Removed {removed.part.name}.{' '}
              <button
                type="button"
                className="parts-text-button"
                disabled={busy}
                onClick={undoRemove}
              >
                Undo
              </button>
              <button
                type="button"
                className="parts-remove-button"
                aria-label="Dismiss undo"
                onClick={() => setRemoved(null)}
              >
                ×
              </button>
            </span>
          )}
        </div>
      </section>
      {editor && (
        <PartEditor
          part={editor}
          units={units}
          onSave={state.updatePart}
          onClose={() => setEditor(null)}
          onSource={() => {
            const source = editor.source;
            setEditor(null);
            void saveAndOpen('step', source);
          }}
        />
      )}
    </div>
  );
}
