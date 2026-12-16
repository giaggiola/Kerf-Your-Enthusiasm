import { and, eq } from 'drizzle-orm';
import { db } from '@/db';
import { projects, stocks, cuts, projectStepFiles } from '@/db/schema';
import { dedupeStepCuts } from './projects';
import type { SavedPlan } from '@/features/cut-planning/domain/plan';
import type { ManualOverrides, UnitSystem } from '@/types';

type Dimensions = {
  id?: string | null;
  l: number;
  w: number;
  t?: number;
  qty: number;
  mat?: string;
};

type CutInput = Dimensions & {
  label: string;
  group?: string;
  stepFileId?: string | null;
  stepSessionId?: string | null;
  stepBodyIndex?: number | null;
  stepFaceIndex?: number | null;
};

export type ProjectInput = {
  updatedAt?: string;
  name?: string;
  description?: string | null;
  units?: UnitSystem;
  kerf?: number;
  groupMultipliers?: Record<string, number>;
  layoutOverrides?: ManualOverrides;
  planInches?: SavedPlan;
  layoutExcludedKeys?: string[];
  layoutPadding?: number;
  layoutHasActive?: boolean;
  stepActiveFileId?: string | null;
  stocks?: (Dimensions & { name: string })[];
  cuts?: CutInput[];
};

export class ProjectError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

function validateRows(rows: Dimensions[]) {
  if (!Array.isArray(rows) || rows.length > 10000)
    throw new ProjectError('Use at most 10,000 rows per list.');
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row || ![row.l, row.w].every(n => Number.isFinite(n) && n > 0) ||
        !Number.isFinite(row.t ?? 0) || (row.t ?? 0) < 0 ||
        !Number.isInteger(row.qty) || row.qty < 1 || row.qty > 2147483647)
      throw new ProjectError('Check the dimensions and quantities before saving.');
    if (row.id != null) {
      if (!row.id || typeof row.id !== 'string' || ids.has(row.id))
        throw new ProjectError('Duplicate or missing row identity.');
      ids.add(row.id);
    }
  }
}

export function nextRevision(previous: Date) {
  return new Date(Math.max(Date.now(), previous.getTime() + 1));
}

/** Hold the project lock through revision checking and both child replacements. */
export async function writeProject(userId: string, input: ProjectInput, id?: string) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ProjectError('Invalid project data.');
  if ((!id || input.name !== undefined) && (typeof input.name !== 'string' || !input.name.trim()))
    throw new ProjectError('Give the project a name.');
  if (input.units !== undefined && input.units !== 'mm' && input.units !== 'in')
    throw new ProjectError('Invalid project units.');
  for (const n of [input.kerf, input.layoutPadding]) {
    if (n !== undefined && (!Number.isFinite(n) || n < 0))
      throw new ProjectError('Check the blade kerf and sheet margin.');
  }
  if (input.cuts !== undefined) validateRows(input.cuts);
  if (input.stocks !== undefined) validateRows(input.stocks);
  const data = {
    name: input.name?.trim(),
    description: input.description,
    kerf: input.kerf,
    units: input.units,
    groupMultipliers: JSON.stringify(input.groupMultipliers),
    layoutOverrides: JSON.stringify(input.planInches && input.layoutHasActive
      ? { version: 1, overrides: input.layoutOverrides ?? {}, planInches: input.planInches }
      : input.layoutOverrides),
    layoutExcludedKeys: JSON.stringify(input.layoutExcludedKeys),
    layoutPadding: input.layoutPadding,
    layoutHasActive: input.layoutHasActive,
    stepActiveFileId: input.stepActiveFileId,
  };

  return db.transaction(async (tx) => {
    const projectId = id ?? crypto.randomUUID();
    if (id) {
      const [existing] = await tx.select().from(projects)
        .where(and(eq(projects.id, id), eq(projects.userId, userId))).for('update');
      if (!existing) throw new ProjectError('Project not found.', 404);
      if (input.updatedAt !== undefined && Date.parse(input.updatedAt) !== existing.updatedAt.getTime()) {
        throw new ProjectError('This cut list changed elsewhere. Reload before editing the layout again.', 409);
      }
      // Switching a viewer tab is not an edit to the cut list.
      const tabOnly = Object.keys(input).every(key => key === 'stepActiveFileId');
      await tx.update(projects).set({
        ...data, updatedAt: tabOnly ? existing.updatedAt : nextRevision(existing.updatedAt),
      }).where(eq(projects.id, id));
    } else {
      await tx.insert(projects).values({ ...data, id: projectId, name: data.name!, userId });
    }

    const referenced = [input.stepActiveFileId, ...(input.cuts ?? []).map(c => c.stepFileId)];
    if (referenced.some(Boolean)) {
      const files = await tx.select({ id: projectStepFiles.id }).from(projectStepFiles)
        .where(eq(projectStepFiles.projectId, projectId));
      const known = new Set(files.map(f => f.id));
      if (referenced.some(file => file && !known.has(file)))
        throw new ProjectError('A STEP file is missing from this project. Reopen the project and check the source.', 409);
    }

    const dimensions = (row: Dimensions, sortOrder: number) => ({
      id: row.id ?? crypto.randomUUID(), projectId, sortOrder,
      length: row.l, width: row.w, thickness: row.t ?? 0, quantity: row.qty,
    });
    // Keep each statement below the PostgreSQL parameter limit.
    if (input.stocks) {
      if (id) await tx.delete(stocks).where(eq(stocks.projectId, id));
      const values = input.stocks.map((s, i) => ({
        ...dimensions(s, i), name: s.name, material: s.mat ?? 'Plywood',
      }));
      for (let i = 0; i < values.length; i += 1000)
        await tx.insert(stocks).values(values.slice(i, i + 1000));
    }
    if (input.cuts) {
      if (id) await tx.delete(cuts).where(eq(cuts.projectId, id));
      const values = dedupeStepCuts(input.cuts).map((c, i) => ({
        ...dimensions(c, i), label: c.label, material: c.mat ?? '', groupName: c.group ?? '',
        stepFileId: c.stepFileId, stepSessionId: c.stepSessionId,
        stepBodyIndex: c.stepBodyIndex, stepFaceIndex: c.stepFaceIndex,
      }));
      for (let i = 0; i < values.length; i += 1000)
        await tx.insert(cuts).values(values.slice(i, i + 1000));
    }
    return tx.query.projects.findFirst({
      where: eq(projects.id, projectId),
      with: {
        stocks: { orderBy: stocks.sortOrder }, cuts: { orderBy: cuts.sortOrder }, stepFiles: true,
      },
    }).then(project => project!);
  });
}
