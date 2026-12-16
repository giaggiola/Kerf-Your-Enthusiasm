import { NextRequest, NextResponse } from 'next/server';
import { getSession, unauthorized } from '@/lib/session';
import { db } from '@/db';
import { projects, stocks, cuts, projectStepFiles } from '@/db/schema';
import { eq, and } from 'drizzle-orm';
import { deletePersistedProjectStepDirectory } from '@/server/project-step-files';
import { dedupeStepCuts, serializeProjectDetail } from '@/server/projects';

import { ProjectError, writeProject } from '@/server/write-project';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();

  const { id } = await params;

  if (request.nextUrl.searchParams.get('view') === 'parts') {
    const data = await db.query.projects.findFirst({
      where: and(eq(projects.id, id), eq(projects.userId, session.user.id)),
      columns: { id: true, name: true, units: true, updatedAt: true },
      with: { cuts: { orderBy: cuts.sortOrder }, stepFiles: { columns: { id: true, filename: true } } },
    });
    if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ ...data, cuts: dedupeStepCuts(data.cuts) });
  }

  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, id), eq(projects.userId, session.user.id)),
    with: {
      stocks: { orderBy: stocks.sortOrder },
      cuts: { orderBy: cuts.sortOrder },
      stepFiles: true,
    },
  });

  if (!project) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  return NextResponse.json(await serializeProjectDetail(project));
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();

  const { id } = await params;
  try {
    const body = await request.json().catch(() => null);
    const updated = await writeProject(session.user.id, body, id);
    if (request.nextUrl.searchParams.get('view') === 'revision' ||
        Object.keys(body).every(key => key === 'stepActiveFileId')) {
      return NextResponse.json({ updatedAt: updated.updatedAt });
    }
    return NextResponse.json(await serializeProjectDetail(updated));
  } catch (error) {
    if (error instanceof ProjectError)
      return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();

  const { id } = await params;

  // Verify ownership
  const existing = await db.query.projects.findFirst({
    where: and(eq(projects.id, id), eq(projects.userId, session.user.id)),
  });

  if (!existing) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  // Delete project (cascades to stocks and cuts)
  await db.delete(projects).where(eq(projects.id, id));
  await db.delete(projectStepFiles).where(eq(projectStepFiles.projectId, id));
  await deletePersistedProjectStepDirectory(id);

  return new NextResponse(null, { status: 204 });
}
