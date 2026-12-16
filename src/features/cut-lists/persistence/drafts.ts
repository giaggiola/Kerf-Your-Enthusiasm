import { validateDocument, type PartsDocument } from '../domain/parts';

export type Draft = { document: PartsDocument; updatedAt: string; dirty: boolean };
export const draftKey = (id?: string) => `kerf-parts-draft:${id ?? 'new'}`;

export function decodeDraft(raw: string | null): Draft | null {
  if (!raw) return null;
  try {
    const draft = JSON.parse(raw);
    const doc = draft?.document;
    // A blank title is a valid intermediate edit. Missing fields, on the
    // other hand, can make the next save fail in the storage adapter.
    if (
      draft?.dirty !== true ||
      typeof draft.updatedAt !== 'string' ||
      typeof doc?.name !== 'string' ||
      !Array.isArray(doc.parts) ||
      !doc.parts.every((part: Record<string, unknown>) =>
        ['id', 'name', 'material', 'group'].every((key) => typeof part?.[key] === 'string')
      ) ||
      validateDocument({ name: 'Draft', parts: doc.parts })
    ) return null;
    return draft;
  } catch {
    return null;
  }
}

export function openDraft(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, id?: string) {
  const key = draftKey(id);
  let last = storage.getItem(key);
  // A second tab may have changed this draft since our last read. Never
  // clear or overwrite its edits on a late response from the server.
  function checkCurrent() {
    if (storage.getItem(key) !== last) {
      throw new Error('This draft changed in another tab. Download your changes before leaving.');
    }
  }
  return {
    draft: decodeDraft(last),
    write(draft: Draft) {
      checkCurrent();
      const raw = JSON.stringify(draft);
      storage.setItem(key, raw);
      last = raw;
    },
    clear(backup = false) {
      checkCurrent();
      if (!last) return;
      if (backup) storage.setItem(`${key}:previous`, last);
      storage.removeItem(key);
      last = null;
    },
  };
}
