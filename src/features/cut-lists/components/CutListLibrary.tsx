'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useSession } from '@/lib/auth-client';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { draftKey, type Draft } from '../persistence/drafts';
import { readResponse } from '../persistence/repository';

interface ListSummary {
  id: string;
  name: string;
  updatedAt: string;
  cuts: { quantity: number }[];
}

export function CutListLibrary() {
  const { data: session, isPending } = useSession();
  const [draft] = useLocalStorage<Draft | null>(draftKey(), null);
  const hasDraft = draft?.dirty && Array.isArray(draft.document?.parts);
  return (
    <div className="parts-page cut-list-library">
      <header className="parts-page-header">
        <h1 className="parts-heading">Cut lists</h1>
        <div className="parts-header-actions">
          <Link href="/cut-list/new" className="app-button-primary">
            {hasDraft ? 'Continue draft' : 'New cut list'}
          </Link>
          {session && (
            <details className="parts-library-menu">
              <summary aria-label="More cut list actions">···</summary>
              <Link href="/dashboard">Import &amp; manage project bundles</Link>
            </details>
          )}
        </div>
      </header>
      {isPending ? (
        <p className="parts-loading" role="status">
          Loading cut lists…
        </p>
      ) : session ? (
        <SavedLists key={session.user.id} />
      ) : (
        <div className="parts-empty">
          <p>{hasDraft ? 'Your draft is in this browser.' : 'Start with the parts you need.'}</p>
          <span>
            {hasDraft ? 'Continue editing, or ' : 'Create a list, or '}
            <Link href="/login?callbackUrl=/cut-list">log in</Link> to open
            saved work.
          </span>
        </div>
      )}
    </div>
  );
}

function SavedLists() {
  const [lists, setLists] = useState<ListSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/v1/projects?view=summary', { signal: controller.signal })
      .then(readResponse<ListSummary[]>)
      .then((data) => {
        if (!Array.isArray(data)) throw new Error('Could not load cut lists.');
        if (!controller.signal.aborted) setLists(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : 'Could not load cut lists.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [retry]);

  if (loading)
    return <p className="parts-loading" role="status">Loading cut lists…</p>;

  if (error)
    return (
      <div className="parts-notice" role="alert">
        <p>{error}</p>
        <button
          className="parts-text-button"
          onClick={() => {
            setLoading(true);
            setError('');
            setRetry((value) => value + 1);
          }}
        >
          Try again
        </button>
      </div>
    );

  if (!lists.length)
    return (
      <div className="parts-empty">
        <p>No saved cut lists yet.</p>
        <span>Start with dimensions or a 3D model.</span>
      </div>
    );

  const query = filter.trim().toLowerCase();
  const matches = lists.filter((list) => list.name.toLowerCase().includes(query));
  return (
    <>
      {lists.length > 5 && (
        <input
          className="parts-search"
          type="search"
          aria-label="Find a cut list"
          placeholder="Find a cut list"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      )}
      <div className="cut-list-rows">
        {matches.map((list) => {
          const count = list.cuts.reduce((sum, part) => sum + part.quantity, 0);
          return (
            <Link key={list.id} href={`/projects/${list.id}`} className="cut-list-row">
              <span>{list.name}</span>
              <span className="cut-list-count">
                {count} {count === 1 ? 'piece' : 'pieces'}
              </span>
              <time dateTime={list.updatedAt}>
                {new Date(list.updatedAt).toLocaleDateString('en-GB', {
                  day: 'numeric',
                  month: 'short',
                  year: 'numeric',
                })}
              </time>
              <span aria-hidden="true">→</span>
            </Link>
          );
        })}
      </div>
      {!matches.length && <p className="parts-loading" role="status">No matching cut lists.</p>}
    </>
  );
}
