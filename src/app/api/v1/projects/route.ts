import { NextRequest, NextResponse } from 'next/server';
import { getSession, unauthorized } from '@/lib/session';
import { db } from '@/db';
import { projects } from '@/db/schema';
import { eq, desc } from 'drizzle-orm';
import { rateLimit, getClientIP, rateLimitResponse } from '@/lib/rate-limit';

import { ProjectError, writeProject } from '@/server/write-project';

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) return unauthorized();

  if (request.nextUrl.searchParams.get('view') === 'summary') {
    const summaries = await db.query.projects.findMany({
      where: eq(projects.userId, session.user.id),
      columns: { id: true, name: true, updatedAt: true },
      with: { cuts: { columns: { quantity: true } } },
      orderBy: [desc(projects.updatedAt)],
    });
    return NextResponse.json(summaries);
  }

  const userProjects = await db.query.projects.findMany({
    where: eq(projects.userId, session.user.id),
    with: {
      stocks: true,
      cuts: true,
    },
    orderBy: [desc(projects.updatedAt)],
  });

  return NextResponse.json(userProjects);
}

export async function POST(request: NextRequest) {
  // Rate limit: 20 projects per hour per IP
  const ip = getClientIP(request);
  const rl = rateLimit(`projects:create:${ip}`, { limit: 20, windowMs: 3600000 });
  if (!rl.success) {
    return rateLimitResponse(rl.resetIn);
  }

  const session = await getSession();

  if (!session) return unauthorized();

  try {
    const created = await writeProject(session.user.id, await request.json().catch(() => null));
    return NextResponse.json(created, { status: 201 });
  } catch (error) {
    if (error instanceof ProjectError)
      return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
