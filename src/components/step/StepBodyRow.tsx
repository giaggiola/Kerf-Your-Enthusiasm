'use client';

import { useState, useRef, useEffect } from 'react';

interface Props {
  available: boolean;
  included: boolean;
  name: string;
  selected: boolean;
  confirmed: boolean;
  onSelect: () => void;
  onToggle: () => void;
  onRename: (name: string) => void;
}

export function StepBodyRow({ available, included, name, selected, confirmed, onSelect, onToggle, onRename }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const commit = () => {
    setEditing(false);
    const trimmed = draft.trim();
    if (trimmed && trimmed !== name) onRename(trimmed);
    else setDraft(name);
  };

  return (
    <div
      className={`flex cursor-pointer items-center gap-2 rounded-none px-2.5 py-2 transition-colors ${
        selected
          ? 'bg-[var(--accent-soft)] text-[var(--accent-dark)]'
          : included
            ? 'text-[var(--foreground)] hover:bg-black/[0.03]'
            : 'text-[var(--muted)] opacity-45 hover:bg-black/[0.03]'
      }`}
    >
      {/* Include checkbox */}
      <input
        type="checkbox"
        aria-label={`Include ${name}`}
        title={available ? 'Include this part' : 'No planar faces'}
        disabled={!available} checked={included}
        onChange={(e) => { e.stopPropagation(); onToggle(); }}
        onClick={(e) => e.stopPropagation()}
        className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
      />

      {/* Name */}
      {editing ? (
        <input
          ref={inputRef}
          aria-label="Part name" value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') { setEditing(false); setDraft(name); }
          }}
          onClick={(e) => e.stopPropagation()}
          className="min-w-0 flex-1 rounded border border-[var(--line)] bg-white px-1.5 py-0.5 text-xs text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
        />
      ) : (
        <button
          onClick={onSelect} title={name} aria-pressed={selected}
          className="min-w-0 flex-1 truncate text-left text-xs font-medium"
        >{name}</button>
      )}

      {/* Rename pencil */}
      <button
        title="Rename" aria-label={`Rename ${name}`}
        onClick={(e) => { e.stopPropagation(); setEditing(true); setDraft(name); }}
        className="shrink-0 p-0.5 text-[#b6bcb5] hover:text-[var(--ink)]"
      >
        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M15.232 5.232l3.536 3.536M9 13l6.586-6.586a2 2 0 012.828 0l.172.172a2 2 0 010 2.828L12 16H9v-3z" />
        </svg>
      </button>

      {/* Confirmed indicator */}
      <span
        title={!available ? 'No planar faces' : confirmed ? 'Face confirmed' : 'No face selected yet'}
        className="shrink-0"
      >
        {!available ? <span aria-label="No planar faces">–</span> : confirmed ? (
          <svg className="h-3.5 w-3.5 text-[var(--success)]" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
          </svg>
        ) : (
          <svg className="h-3.5 w-3.5 text-[#c3c8c1]" fill="none" stroke="currentColor" viewBox="0 0 20 20">
            <circle cx="10" cy="10" r="7" strokeWidth="1.5" strokeDasharray="3 2" />
          </svg>
        )}
      </span>
    </div>
  );
}
