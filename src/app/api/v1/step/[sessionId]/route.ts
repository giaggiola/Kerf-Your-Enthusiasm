import { NextRequest } from 'next/server';

import { stepFetch, readJsonResponse, stepBackendUnavailable } from '../_utils';
import { getSession, unauthorized } from '@/lib/session';

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();

  const { sessionId } = await params;
  try {
    const upstream = await stepFetch(session.user.id, `/session/${sessionId}`, { method: 'DELETE' });
    return readJsonResponse(upstream, 'Failed to delete STEP session');
  } catch {
    return stepBackendUnavailable('STEP backend unavailable');
  }
}
