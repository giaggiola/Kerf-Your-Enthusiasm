import { NextRequest, NextResponse } from 'next/server';
import { getSession, unauthorized } from '@/lib/session';
import { db } from '@/db';
import { projects, cuts, projectStepFiles } from '@/db/schema';
import { eq, and, max } from 'drizzle-orm';
import { nextRevision } from '@/server/write-project';
import { getStepCutDedupKey } from '@/server/projects';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) return unauthorized();
  const { id } = await params;

  const body = await request.json().catch(() => null);
  if (!Array.isArray(body?.cuts) || body.cuts.length > 10000) {
    return NextResponse.json({ error: 'Invalid cut list.' }, { status: 400 });
  }
  return db.transaction(async (tx) => {
    // Verify ownership
    const [project] = await tx
      .select()
      .from(projects)
      .where(and(eq(projects.id, id), eq(projects.userId, session.user.id)))
      .for('update');
    if (!project) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }

    const newCuts: {
      label: string;
      l: number;
      w: number;
      t?: number;
      qty: number;
      mat: string;
      group?: string;
      stepFileId?: string;
      stepSessionId?: string;
      stepBodyIndex?: number;
      stepFaceIndex?: number;
    }[] = body.cuts ?? [];

    if (!newCuts.length) {
      return NextResponse.json({ added: 0 });
    }

    const sources = await tx.select({ id: projectStepFiles.id }).from(projectStepFiles)
      .where(eq(projectStepFiles.projectId, id));
    const sourceIds = new Set(sources.map(file => file.id));
    if (newCuts.some(c => !c || typeof c.label !== 'string' ||
      !Number.isInteger(c.qty) || c.qty < 1 || c.qty > 2147483647 ||
      ![c.l, c.w].every(n => Number.isFinite(n) && n > 0) ||
      !Number.isFinite(c.t ?? 0) || (c.t ?? 0) < 0 ||
      (c.stepFileId && !sourceIds.has(c.stepFileId)))) {
      return NextResponse.json({ error: 'Check the part dimensions, quantity and STEP source.' }, { status: 400 });
    }

    const existingStepCuts = await tx.query.cuts.findMany({
      where: eq(cuts.projectId, id),
      columns: {
        stepFileId: true,
        stepSessionId: true,
        stepBodyIndex: true,
        stepFaceIndex: true,
      },
    });

    const existingStepKeys = new Set(
      existingStepCuts
        .map((cut) => getStepCutDedupKey(cut))
        .filter((key): key is string => Boolean(key)),
    );

    const dedupedCuts = newCuts.filter((cut) => {
      const key = getStepCutDedupKey(cut);
      if (!key) {
        return true;
      }
      if (existingStepKeys.has(key)) {
        return false;
      }

      existingStepKeys.add(key);
      return true;
    });

    if (!dedupedCuts.length) {
      return NextResponse.json(
        { added: 0, skipped: newCuts.length },
        { status: 200 },
      );
    }

    // Find current max sortOrder so appended items follow existing ones
    const [{ maxOrder }] = await tx
      .select({ maxOrder: max(cuts.sortOrder) })
      .from(cuts)
      .where(eq(cuts.projectId, id));

    const startOrder = (maxOrder ?? -1) + 1;

    const values = dedupedCuts.map((c, i) => ({
        projectId: id,
        label: c.label,
        length: c.l,
        width: c.w,
        thickness: c.t ?? 0,
        quantity: c.qty,
        material: c.mat || '',
        groupName: c.group || '',
        stepFileId: c.stepFileId ?? null,
        stepSessionId: c.stepSessionId ?? null,
        stepBodyIndex: c.stepBodyIndex ?? null,
        stepFaceIndex: c.stepFaceIndex ?? null,
        sortOrder: startOrder + i,
      }));
    for (let i = 0; i < values.length; i += 1000)
      await tx.insert(cuts).values(values.slice(i, i + 1000));

    await tx
      .update(projects)
      .set({
        updatedAt: nextRevision(project.updatedAt),
        layoutHasActive: false,
        layoutOverrides: '{}',
        layoutExcludedKeys: '[]',
      })
      .where(eq(projects.id, id));

    return NextResponse.json(
      {
        added: dedupedCuts.length,
        skipped: newCuts.length - dedupedCuts.length,
      },
      { status: 201 },
    );
  });
}
