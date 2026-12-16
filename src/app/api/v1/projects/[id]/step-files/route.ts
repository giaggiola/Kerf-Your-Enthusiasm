import { NextRequest, NextResponse } from 'next/server';
import { and, eq, max } from 'drizzle-orm';

import { db } from '@/db';
import { projectStepFiles, projects } from '@/db/schema';
import { getSession, unauthorized } from '@/lib/session';
import {
  cacheStepSession,
  deletePersistedProjectStepFile,
  persistProjectStepFile,
  stringifyPersistedStepBodyState,
} from '@/server/project-step-files';
import { stepFetch, stepBackendUnavailable } from '@/app/api/v1/step/_utils';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();
  const { id } = await params;

  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, id), eq(projects.userId, session.user.id)),
  });
  if (!project) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const formData = await request.formData();
  const file = formData.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json({ detail: 'Missing STEP file upload' }, { status: 400 });
  }

  if (!file.name.match(/\.(step|stp)$/i)) {
    return NextResponse.json({ detail: 'Files must be .step or .stp' }, { status: 400 });
  }

  // The upload is already a File. Pass it through without duplicating its
  // buffer or writing a permanent copy of a file that might fail parsing.
  let upstream: Response;
  try {
    upstream = await stepFetch(session.user.id, '/session/upload', { method: 'POST', body: formData });
  } catch {
    return stepBackendUnavailable('STEP backend unavailable');
  }
  if (!upstream.ok) {
    const errorPayload = await upstream.json().catch(() => ({ detail: 'STEP upload failed' }));
    return NextResponse.json(errorPayload, { status: upstream.status });
  }

  const uploadPayload = await upstream.json() as {
    session_id: string;
    bodies: unknown[];
  };
  const stepFileId = crypto.randomUUID();
  const persisted = await persistProjectStepFile({
    projectId: id, stepFileId, filename: file.name, buffer: Buffer.from(await file.arrayBuffer()),
  });

  let sortOrder: number;
  try {
    sortOrder = await db.transaction(async (tx) => {
      await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).for('update');
      const [{ maxOrder }] = await tx
        .select({ maxOrder: max(projectStepFiles.sortOrder) })
        .from(projectStepFiles)
        .where(eq(projectStepFiles.projectId, id));
      const order = (maxOrder ?? -1) + 1;
      await tx.insert(projectStepFiles).values({
        id: stepFileId, projectId: id, filename: file.name, ...persisted,
        bodyState: stringifyPersistedStepBodyState([]), selectedBodyIndex: 0, sortOrder: order,
      });
      return order;
    });
  } catch (error) {
    await deletePersistedProjectStepFile(persisted.storagePath);
    await stepFetch(session.user.id, `/session/${uploadPayload.session_id}`, { method: 'DELETE' }).catch(() => {});
    throw error;
  }
  cacheStepSession(stepFileId, uploadPayload.session_id);

  return NextResponse.json({
    id: stepFileId,
    filename: file.name,
    fileSize: persisted.fileSize,
    selectedBodyIndex: 0,
    sortOrder,
    bodyState: [],
    sessionId: uploadPayload.session_id,
    bodies: uploadPayload.bodies ?? [],
  });
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();
  const { id } = await params;

  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, id), eq(projects.userId, session.user.id)),
    with: {
      stepFiles: true,
      cuts: {
        columns: {
          stepFileId: true,
        },
      },
    },
  });
  if (!project) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  return NextResponse.json({
    stepFiles: project.stepFiles,
    referencedStepFileIds: [...new Set(project.cuts.map((cut) => cut.stepFileId).filter(Boolean))],
    stepActiveFileId: project.stepActiveFileId ?? null,
  });
}
