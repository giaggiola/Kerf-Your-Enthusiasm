import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeDraft, draftKey, openDraft } from '../persistence/drafts';
import { readResponse } from '../persistence/repository';
import { editPartField, partFieldText } from './inline-parts';
import {
  parseDimension,
  partFromStorage,
  partToStorage,
  sourceQuery,
  validateDocument,
} from './parts';

const stored = {
  id: 'part-1',
  label: 'Shelf',
  length: 24,
  width: 12,
  thickness: 0.75,
  quantity: 2,
  material: 'Plywood',
  groupName: 'Cabinet',
  stepFileId: 'file-1',
  stepBodyIndex: 0,
  stepFaceIndex: 0,
};

test('inline edits validate quantities and dimensions while preserving source and display precision', () => {
  const part = { ...partFromStorage(stored, 'in'), source: undefined };
  assert.ok(Math.abs(editPartField(part, 'thickness', '3/4', 'in').part!.thickness - 19.05) < 1e-10);
  assert.equal(editPartField(part, 'length', '764', 'mm').part?.length, 764);
  assert.equal(editPartField(part, 'name', 'Top', 'mm').part?.id, part.id);
  for (const quantity of ['0', '-1', '1.5', '1e3', '2abc', ''])
    assert.ok(editPartField(part, 'quantity', quantity, 'mm').error);
  assert.ok(editPartField(part, 'length', '0', 'mm').error);
  assert.ok(editPartField(part, 'name', ' ', 'mm').error);
  assert.equal(editPartField(part, 'thickness', '', 'mm').part?.thickness, 0);
  const precise = { ...part, length: 764.123456789 };
  assert.equal(editPartField(precise, 'length', partFieldText(precise, 'length', 'in'), 'in').part?.length, precise.length);
  const imported = partFromStorage(stored, 'in');
  assert.deepEqual(editPartField(imported, 'length', '100', 'mm').part, imported);
  assert.deepEqual(editPartField(imported, 'material', 'Oak', 'mm').part?.source, imported.source);
});

test('inch fractions, decimals and metric input describe the same physical length', () => {
  assert.ok(
    Math.abs(parseDimension('24', 'in')! - parseDimension('609.6', 'mm')!) <
      1e-9,
  );
  assert.ok(Math.abs(parseDimension('3/4', 'in')! - 19.05) < 1e-9);
  assert.ok(Math.abs(parseDimension('1 1/2', 'in')! - 38.1) < 1e-10);
  for (const invalid of ['-1', 'Infinity', '1/0', '24abc', '', '1e3', '2+3'])
    assert.equal(parseDimension(invalid, 'in'), null);
  assert.equal(parseDimension('1/2', 'mm'), null);
});

test('source identity and dimensions survive the storage boundary', () => {
  const part = partFromStorage(stored, 'in', { 'file-1': 'cabinet.step' });
  assert.ok(Math.abs(part.length - 609.6) < 1e-9);
  assert.equal(part.source?.filename, 'cabinet.step');
  const roundTrip = partToStorage(part, 'in');
  assert.equal(roundTrip.id, stored.id);
  assert.equal(roundTrip.l, 24);
  assert.equal(roundTrip.w, 12);
  assert.equal(roundTrip.t, 0.75);
  assert.equal(roundTrip.stepBodyIndex, 0);
  assert.equal(roundTrip.stepFaceIndex, 0);
  assert.equal(roundTrip.group, 'Cabinet');
  assert.ok(Math.abs(partToStorage(part, 'mm').l - 609.6) < 1e-9);
});

test('equal names and sizes stay separate parts; duplicate identities and invalid quantities fail', () => {
  const part = partFromStorage(stored, 'in');
  assert.equal(
    validateDocument({
      name: 'Cabinet',
      parts: [part, { ...part, id: 'part-2', source: undefined }],
    }),
    null,
  );
  assert.match(
    validateDocument({ name: 'Cabinet', parts: [part, part] })!,
    /unique identity/,
  );
  for (const quantity of [0, -1, 1.5, NaN])
    assert.match(
      validateDocument({ name: 'Cabinet', parts: [{ ...part, quantity }] })!,
      /quantity/,
    );
  assert.match(
    validateDocument({ name: 'Cabinet', parts: [{ ...part, length: 0 }] })!,
    /length and width/,
  );
});

test('reviewing a source restores the exact STEP face, including index zero', () => {
  assert.equal(sourceQuery(partFromStorage(stored, 'in').source), '?file=file-1&body=0&face=0');
  assert.equal(sourceQuery({ fileId: 'a&b', bodyIndex: 1 }), '?file=a%26b&body=1');
  assert.equal(sourceQuery({ sessionId: 'old' }), '');
  assert.equal(sourceQuery(), '');
});

test('unspecified thickness displays as an empty input and remains a wildcard', () => {
  const part = { ...partFromStorage(stored, 'in'), thickness: 0, source: undefined };
  assert.equal(partFieldText(part, 'thickness', 'mm'), '');
  assert.equal(editPartField(part, 'thickness', '', 'mm').part, part);
  assert.equal(editPartField(part, 'thickness', '3/4', 'in').part?.thickness.toFixed(2), '19.05');
});

test('reject impossible dimension conversions and quantities outside PostgreSQL integer range', () => {
  const part = partFromStorage(stored, 'in');
  assert.equal(parseDimension('9'.repeat(307), 'in'), null);
  assert.match(editPartField(part, 'quantity', '2147483648', 'in').error!, /quantity/);
});

const localDraft = {
  dirty: true,
  updatedAt: '2026-09-01T12:00:00.000Z',
  document: { name: '', parts: [partFromStorage(stored, 'in')] },
};

function browserStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  };
}

test('restore unfinished titles and reject stale or malformed browser records', () => {
  const raw = JSON.stringify(localDraft);
  assert.equal(decodeDraft(raw)?.document.name, '');
  assert.equal(decodeDraft(raw)?.document.parts[0].source?.faceIndex, 0);
  assert.equal(decodeDraft(JSON.stringify({ ...localDraft, dirty: false })), null);
  assert.equal(decodeDraft(raw.replace('"material"', '"other"')), null);
  assert.equal(decodeDraft('{'), null);
  assert.equal(decodeDraft(null), null);
});

test('retry reads are non-destructive and stale tabs cannot overwrite or clear a newer draft', () => {
  const storage = browserStorage();
  const key = draftKey('project');
  const first = openDraft(storage, 'project');
  first.write(localDraft);
  const retry = openDraft(storage, 'project');
  assert.equal(retry.draft?.document.parts[0].name, 'Shelf');
  const next = { ...localDraft, document: { ...localDraft.document, name: 'Cupboard' } };
  retry.write(next);
  assert.throws(() => first.write(localDraft), /another tab/);
  assert.throws(() => first.clear(), /another tab/);
  assert.equal(storage.getItem(key), JSON.stringify(next));
  retry.clear(true);
  assert.equal(storage.getItem(key), null);
  assert.equal(storage.getItem(`${key}:previous`), JSON.stringify(next));
});

test('storage quota errors leave the active draft intact', () => {
  const storage = browserStorage();
  const local = openDraft(storage);
  local.write(localDraft);
  storage.setItem = () => { throw new Error('quota'); };
  assert.throws(() => local.clear(true), /quota/);
  assert.equal(storage.getItem(draftKey()), JSON.stringify(localDraft));
});

test('invalid responses never count as successful project saves', async () => {
  await assert.rejects(readResponse(new Response('<html>')), /Unexpected response/);
  await assert.rejects(readResponse(new Response(null, { status: 401 })), /session/);
  await assert.rejects(readResponse(Response.json({ error: 'Newer revision' }, { status: 409 })), /Newer revision/);
});
