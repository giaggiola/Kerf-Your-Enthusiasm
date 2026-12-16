import { NextRequest } from 'next/server';

import { stepFetch, readJsonResponse, stepBackendUnavailable } from '../../_utils';
import { getSession, unauthorized } from '@/lib/session';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();

  const { sessionId } = await params;
  const body = await request.json().catch(() => null);
  if (request.signal.aborted) return new Response(null, { status: 499 });
  if (!body) return Response.json({ detail: 'Missing preview request.' }, { status: 400 });
  try {
    const upstream = await stepFetch(session.user.id, `/preview`, {
      method: 'POST',
      signal: request.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, session_id: sessionId }),
    });
    return readJsonResponse(upstream, 'Projection preview failed');
  } catch {
    return stepBackendUnavailable('STEP backend unavailable');
  }
}
