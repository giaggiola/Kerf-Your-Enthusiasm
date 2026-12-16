import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';

import { db } from '@/db';
import { cuts, projectStepFiles, projects } from '@/db/schema';
import { getSession, unauthorized } from '@/lib/session';
import {
  clearCachedStepSession,
  deletePersistedProjectStepFile,
  stringifyPersistedStepBodyState,
  type PersistedStepBodyState,
} from '@/server/project-step-files';

async function getOwnedStepFile(projectId: string, fileId: string, userId: string) {
  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, projectId), eq(projects.userId, userId)),
  });
  if (!project) return null;

  const stepFile = await db.query.projectStepFiles.findFirst({
    where: and(eq(projectStepFiles.projectId, projectId), eq(projectStepFiles.id, fileId)),
  });
  if (!stepFile) return null;

  return { project, stepFile };
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; fileId: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();
  const { id, fileId } = await params;

  const owned = await getOwnedStepFile(id, fileId, session.user.id);
  if (!owned) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const body = await request.json() as {
    filename?: string;
    selectedBodyIndex?: number;
    sortOrder?: number;
    bodyState?: PersistedStepBodyState[];
  };

  const [updated] = await db
    .update(projectStepFiles)
    .set({
      filename: typeof body.filename === 'string' ? body.filename : owned.stepFile.filename,
      selectedBodyIndex:
        typeof body.selectedBodyIndex === 'number'
          ? body.selectedBodyIndex
          : owned.stepFile.selectedBodyIndex,
      sortOrder: typeof body.sortOrder === 'number' ? body.sortOrder : owned.stepFile.sortOrder,
      bodyState:
        body.bodyState !== undefined
          ? stringifyPersistedStepBodyState(body.bodyState)
          : owned.stepFile.bodyState,
      updatedAt: new Date(),
    })
    .where(eq(projectStepFiles.id, fileId))
    .returning();

  if (!updated) return NextResponse.json({ error: 'File not found' }, { status: 404 });
  return NextResponse.json(updated);
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; fileId: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();
  const { id, fileId } = await params;

  // Use the same project lock as cut import and layout replacement.
  const result = await db.transaction(async tx => {
    const [owned] = await tx.select().from(projects)
      .where(and(eq(projects.id, id), eq(projects.userId, session.user.id))).for('update');
    if (!owned) return { status: 404 } as const;
    const referenced = await tx.query.cuts.findFirst({
      where: and(eq(cuts.projectId, id), eq(cuts.stepFileId, fileId)),
      columns: { id: true },
    });
    if (referenced) return { status: 409 } as const;
    const [file] = await tx.delete(projectStepFiles)
      .where(and(eq(projectStepFiles.id, fileId), eq(projectStepFiles.projectId, id))).returning();
    if (!file) return { status: 404 } as const;
    if (owned.stepActiveFileId === fileId) {
      await tx.update(projects).set({ stepActiveFileId: null }).where(eq(projects.id, id));
    }
    return { status: 204, storagePath: file.storagePath } as const;
  });
  if (result.status !== 204) {
    const detail = result.status === 409 ? 'This STEP file is still referenced by parts in the project.' : 'File not found';
    return NextResponse.json({ detail }, { status: result.status });
  }

  clearCachedStepSession(fileId);
  await deletePersistedProjectStepFile(result.storagePath);
  return new NextResponse(null, { status: 204 });
}
