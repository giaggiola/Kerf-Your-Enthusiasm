import { NextRequest } from 'next/server';

import { stepFetch, readJsonResponse, stepBackendUnavailable } from '../../_utils';
import { getSession, unauthorized } from '@/lib/session';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();

  const { sessionId } = await params;
  try {
    const upstream = await stepFetch(session.user.id, `/session/${sessionId}/mesh`);
    if (upstream.ok) {
      return new Response(upstream.body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' } });
    }
    return readJsonResponse(upstream, 'Mesh fetch failed');
  } catch {
    return stepBackendUnavailable('STEP backend unavailable');
  }
}
